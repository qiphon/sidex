//! Native tsserver bridge: the guest sends an encoded file URI, while the
//! process receives native filesystem paths and structured protocol messages.
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU32, Ordering},
        mpsc, Arc,
    },
    time::{Duration, Instant},
};

pub fn decode_file_uri(uri: &str) -> Result<PathBuf, String> {
    let url = url::Url::parse(uri).map_err(|_| "invalid file URI")?;
    if url.scheme() != "file"
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("tsserver requires an unambiguous file URI".into());
    }
    url.to_file_path()
        .map_err(|()| "file URI is not a native path".into())
}
fn native_path(value: &str) -> Result<PathBuf, String> {
    if value.starts_with("file:") {
        return decode_file_uri(value);
    }
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err("tsserver requires an absolute path".into());
    }
    Ok(path)
}
pub fn parse_request(payload: &str) -> Result<(String, Value, PathBuf), String> {
    let request: Value = serde_json::from_str(payload).map_err(|e| e.to_string())?;
    let command = request["command"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("missing tsserver command")?
        .to_owned();
    let mut args = request["arguments"].clone();
    let file = native_path(args["file"].as_str().ok_or("missing tsserver file")?)?;
    args["file"] = json!(file.to_str().ok_or("unsupported file encoding")?);
    Ok((command, args, file))
}
pub fn project_root(file: &Path, folders: &[String]) -> Option<PathBuf> {
    let workspace = folders
        .iter()
        .filter_map(|r| native_path(r).ok())
        .filter(|r| file.starts_with(r))
        .max_by_key(|r| r.components().count());
    workspace
        .or_else(|| {
            file.ancestors()
                .skip(1)
                .find(|p| p.join("tsconfig.json").is_file() || p.join("jsconfig.json").is_file())
                .map(Path::to_path_buf)
        })
        .or_else(|| file.parent().map(Path::to_path_buf))
}
pub fn open_arguments(
    file: &Path,
    content: &str,
    language: &str,
    folders: &[String],
) -> Result<Value, String> {
    let script_kind = match language {
        "typescript" => "TS",
        "typescriptreact" => "TSX",
        "javascript" => "JS",
        "javascriptreact" => "JSX",
        _ => match file.extension().and_then(|s| s.to_str()).unwrap_or("") {
            "tsx" => "TSX",
            "jsx" => "JSX",
            "js" | "mjs" | "cjs" => "JS",
            _ => "TS",
        },
    };
    let mut args = json!({"file":file.to_str().ok_or("unsupported file encoding")?,"fileContent":content,"scriptKindName":script_kind});
    if let Some(root) = project_root(file, folders) {
        args["projectRootPath"] = json!(root.to_str().ok_or("unsupported workspace encoding")?);
    }
    Ok(args)
}

pub fn change_arguments(file: &Path, old: &str, new: &str) -> Result<Vec<Value>, String> {
    let file = file.to_str().ok_or("unsupported file encoding")?;
    crate::document_sync::compute_incremental_changes(old,new).into_iter().map(|change| {
        let range=change.range.ok_or("incremental range unavailable")?;
        let one=|n:u32|n.checked_add(1).ok_or("position exceeds tsserver limits");
        Ok(json!({"file":file,"line":one(range.start.line)?,"offset":one(range.start.character)?,"endLine":one(range.end.line)?,"endOffset":one(range.end.character)?,"insertString":change.text}))
    }).collect()
}

/// Independent navigation session for installations without a working WASM guest.
pub struct DirectTsNavigation {
    runtime: PathBuf,
    script: PathBuf,
    kind: crate::js_runtime::JsRuntimeKind,
    process: Option<TsServerProcess>,
    documents: HashMap<PathBuf, String>,
}
impl DirectTsNavigation {
    pub fn new(runtime: PathBuf, script: PathBuf, kind: crate::js_runtime::JsRuntimeKind) -> Self {
        Self { runtime, script, kind, process: None, documents: HashMap::new() }
    }
    pub fn reset(&mut self) { self.process = None; self.documents.clear(); }
    pub fn sync_document(&mut self, uri: &str, text: &str, language: &str, folders: &[String]) -> Result<(), String> {
        let file = decode_file_uri(uri)?;
        let result = (|| {
            if self.process.is_none() {
                self.process = Some(TsServerProcess::start_with_runtime(&self.runtime, &self.script, self.kind)?);
            }
            let server = self.process.as_mut().unwrap();
            if let Some(old) = self.documents.get(&file) {
                for change in change_arguments(&file, old, text)? { server.notify("change", &change)?; }
            } else {
                server.notify("open", &open_arguments(&file, text, language, folders)?)?;
            }
            self.documents.insert(file, text.to_owned());
            Ok(())
        })();
        if result.is_err() { self.reset(); }
        result
    }
    pub fn close_document(&mut self, uri: &str) -> Result<(), String> {
        let file = decode_file_uri(uri)?;
        if self.documents.remove(&file).is_some() {
            if let Some(server) = self.process.as_mut() {
                if let Err(error) = server.notify("close", &json!({"file":file})) { self.reset(); return Err(error); }
            }
        }
        Ok(())
    }
    pub fn definition(&mut self, uri: &str, line: u32, character: u32) -> Result<Vec<Value>, String> {
        let file = decode_file_uri(uri)?;
        if !self.documents.contains_key(&file) { return Err("document not synchronized".into()); }
        let line = line.checked_add(1).ok_or("invalid line")?;
        let offset = character.checked_add(1).ok_or("invalid offset")?;
        let response = match self.process.as_mut().ok_or("missing tsserver process")?
            .request_result("definition", &json!({"file":file,"line":line,"offset":offset}))
        {
            Ok(response) => response,
            // A cold project can still be loading. Restarting here discards its
            // progress and makes every subsequent definition query cold again.
            Err(TsServerRequestError::Timeout) => return Err(TsServerRequestError::Timeout.message("definition")),
            Err(error) => {
                self.reset();
                return Err(error.message("definition"));
            }
        };
        if response["success"] != true {
            log::warn!(target: "sidex_navigation", "[SideX-TS] direct tsserver reported unsuccessful definition response");
            return Ok(vec![]);
        }
        Ok(response["body"].as_array().into_iter().flatten().filter_map(|location| {
            let uri = url::Url::from_file_path(location["file"].as_str()?).ok()?;
            let position = |p: &Value| Some(json!({"line":p["line"].as_u64()?.checked_sub(1)?,"character":p["offset"].as_u64()?.checked_sub(1)?}));
            Some(json!({"uri":uri.to_string(),"range":{"start":position(&location["start"])?,"end":position(&location["end"])?}}))
        }).collect())
    }
}

pub enum TsServerRequestError {
    Timeout,
    Connection(String),
}

impl TsServerRequestError {
    pub fn message(self, command: &str) -> String {
        match self {
            Self::Timeout => format!("tsserver request {command}: timed out waiting on channel"),
            Self::Connection(message) => message,
        }
    }
}

pub struct TsServerProcess {
    child: Child,
    stdin: ChildStdin,
    reader: mpsc::Receiver<Result<Value, String>>,
    expected: Arc<AtomicU32>,
    seq: u32,
    started: Instant,
    ready: bool,
    workspace_aliases: HashMap<PathBuf, PathBuf>,
}
impl TsServerProcess {
    pub fn start(bun: &Path, script: &Path) -> Result<Self, String> {
        Self::start_with_runtime(bun, script, crate::js_runtime::JsRuntimeKind::Bun)
    }

    pub fn start_with_runtime(runtime: &Path, script: &Path, kind: crate::js_runtime::JsRuntimeKind) -> Result<Self, String> {
        let started = std::time::Instant::now();
        let failure = crate::startup_log::StartupFailure::new("tsserver", started);
        log::info!(target: "sidex_navigation", "[Startup] service=tsserver state=starting elapsed_ms=0");
        if crate::js_runtime::probe_runtime(runtime, kind).is_none() {
            return Err(format!("Bun runtime unavailable or invalid: {}", runtime.display()));
        }
        let mut command = Command::new(runtime);
        command
            .args(kind.tsserver_args())
            .arg(script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("tsserver spawn failed: {e}"))?;
        let stdin = child.stdin.take().ok_or("missing tsserver stdin")?;
        let stdout = child.stdout.take().ok_or("missing tsserver stdout")?;
        let (sender, reader) = mpsc::channel();
        let expected = Arc::new(AtomicU32::new(0));
        let awaited = expected.clone();
        std::thread::spawn(move || {
            let mut stream = BufReader::new(stdout);
            loop {
                match read_frame(&mut stream) {
                    Ok(message) => {
                        let seq = awaited.load(Ordering::Acquire);
                        if seq != 0
                            && message["type"] == "response"
                            && message["request_seq"].as_u64() == Some(u64::from(seq))
                            && sender.send(Ok(message)).is_err()
                        {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = sender.send(Err(e));
                        break;
                    }
                }
            }
        });
        log::info!(target: "sidex_navigation", "[Startup] service=tsserver state=spawned elapsed_ms={}", started.elapsed().as_millis());
        failure.complete();
        Ok(Self {
            child,
            stdin,
            reader,
            expected,
            seq: 0,
            started,
            ready: false,
            workspace_aliases: HashMap::new(),
        })
    }
    fn next(&mut self) -> Result<u32, String> {
        self.seq = self
            .seq
            .checked_add(1)
            .ok_or("tsserver sequence exhausted")?;
        Ok(self.seq)
    }
    fn send(&mut self, seq: u32, command: &str, args: &Value) -> Result<(), String> {
        serde_json::to_writer(
            &mut self.stdin,
            &json!({"seq":seq,"type":"request","command":command,"arguments":args}),
        )
        .map_err(|e| e.to_string())?;
        self.stdin
            .write_all(b"\n")
            .and_then(|_| self.stdin.flush())
            .map_err(|e| e.to_string())
    }
    pub fn notify(&mut self, command: &str, args: &Value) -> Result<(), String> {
        if command == "open" {
            if let Some(root) = args["projectRootPath"].as_str().map(Path::new) {
                record_workspace_alias(root, &mut self.workspace_aliases);
            }
        }
        let seq = self.next()?;
        self.send(seq, command, args)
    }
    pub fn request(&mut self, command: &str, args: &Value) -> Result<Value, String> {
        self.request_result(command, args).map_err(|error| error.message(command))
    }
    pub fn request_result(&mut self, command: &str, args: &Value) -> Result<Value, TsServerRequestError> {
        let seq = self.next().map_err(TsServerRequestError::Connection)?;
        self.expected.store(seq, Ordering::Release);
        let mut result = (|| {
            self.send(seq, command, args).map_err(TsServerRequestError::Connection)?;
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let remaining = deadline
                    .checked_duration_since(Instant::now())
                    .ok_or(TsServerRequestError::Timeout)?;
                let message = self
                    .reader
                    .recv_timeout(remaining)
                    .map_err(|error| match error {
                        mpsc::RecvTimeoutError::Timeout => TsServerRequestError::Timeout,
                        mpsc::RecvTimeoutError::Disconnected => TsServerRequestError::Connection(format!("tsserver request {command}: {error}")),
                    })?
                    .map_err(TsServerRequestError::Connection)?;
                if message["request_seq"].as_u64() == Some(u64::from(seq)) {
                    break Ok(message);
                }
            }
        })();
        self.expected.store(0, Ordering::Release);
        if let Ok(response) = &mut result {
            // tsserver resolves dependency declarations through realpath. Use
            // the open workspace identity so model URIs don't diverge for the
            // same file (e.g. macOS /var and /private/var or symlinked roots).
            if let Some(body) = response.get_mut("body") {
                restore_workspace_paths(body, &self.workspace_aliases);
            }
        }
        if !self.ready && result.is_ok() {
            self.ready = true;
            log::info!(target: "sidex_navigation", "[Startup] service=tsserver state=ready elapsed_ms={}", self.started.elapsed().as_millis());
        }
        result
    }
}

pub(crate) fn record_workspace_alias(root: &Path, aliases: &mut HashMap<PathBuf, PathBuf>) {
    if let Ok(canonical) = root.canonicalize() {
        aliases.insert(canonical, root.to_path_buf());
    }
}

fn restore_workspace_path(path: &Path, aliases: &HashMap<PathBuf, PathBuf>) -> Option<PathBuf> {
    aliases.iter()
        .filter_map(|(canonical, original)| path.strip_prefix(canonical).ok().map(|suffix| (canonical, original.join(suffix))))
        .max_by_key(|(canonical, _)| canonical.components().count())
        .map(|(_, original)| original)
        .filter(|original| original != path)
}

pub(crate) fn restore_workspace_paths(value: &mut Value, aliases: &HashMap<PathBuf, PathBuf>) {
    match value {
        Value::Array(items) => {
            for item in items { restore_workspace_paths(item, aliases); }
        }
        Value::Object(fields) => {
            for (key, field) in fields {
                if key == "file" {
                    if let Some(path) = field.as_str().map(Path::new) {
                        if let Some(original) = restore_workspace_path(path, aliases) {
                            if let Some(original) = original.to_str() { *field = json!(original); }
                        }
                    }
                } else if key == "uri" || key == "targetUri" {
                    if let Some(path) = field.as_str().and_then(|uri| decode_file_uri(uri).ok()) {
                        if let Some(original) = restore_workspace_path(&path, aliases) {
                            if let Ok(uri) = url::Url::from_file_path(original) { *field = json!(uri.to_string()); }
                        }
                    }
                } else {
                    restore_workspace_paths(field, aliases);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod workspace_path_tests {
    use super::*;

    #[test]
    fn restores_lsp_location_and_link_uris_without_touching_external_targets() {
        let base = std::env::temp_dir();
        let canonical = base.join("sidex-real-workspace");
        let original = base.join("sidex-opened-workspace");
        let uri = |path: PathBuf| url::Url::from_file_path(path).unwrap().to_string();
        let outside = uri(base.join("other-workspace/index.ts"));
        let mut locations = json!([
            { "uri": uri(canonical.join("a.d.ts")) },
            { "targetUri": uri(canonical.join("b.d.ts")) },
            { "uri": outside },
        ]);
        restore_workspace_paths(&mut locations, &HashMap::from([(canonical, original.clone())]));
        assert_eq!(locations[0]["uri"], uri(original.join("a.d.ts")));
        assert_eq!(locations[1]["targetUri"], uri(original.join("b.d.ts")));
        assert_eq!(locations[2]["uri"], outside);
    }
}
impl Drop for TsServerProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
fn read_frame(stream: &mut impl BufRead) -> Result<Value, String> {
    loop {
        let mut length = None;
        loop {
            let mut line = String::new();
            if stream.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
                return Err("tsserver output closed".into());
            }
            if line.trim().is_empty() {
                break;
            }
            if let Some(n) = line.strip_prefix("Content-Length:") {
                length = Some(
                    n.trim()
                        .parse::<usize>()
                        .map_err(|_| "invalid tsserver frame length")?,
                );
            }
        }
        let Some(length) = length else { continue };
        if length == 0 || length > 64 * 1024 * 1024 {
            return Err("tsserver frame exceeds bound".into());
        }
        let mut data = vec![0; length];
        stream.read_exact(&mut data).map_err(|e| e.to_string())?;
        return serde_json::from_slice(&data).map_err(|e| e.to_string());
    }
}
