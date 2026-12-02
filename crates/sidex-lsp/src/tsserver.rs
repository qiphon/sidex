//! Native tsserver bridge: the guest sends an encoded file URI, while the
//! process receives native filesystem paths and structured protocol messages.
use serde_json::{json, Value};
use std::{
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

pub struct TsServerProcess {
    child: Child,
    stdin: ChildStdin,
    reader: mpsc::Receiver<Result<Value, String>>,
    expected: Arc<AtomicU32>,
    seq: u32,
}
impl TsServerProcess {
    pub fn start(node: &Path, script: &Path) -> Result<Self, String> {
        Self::start_with_runtime(node, script, crate::js_runtime::JsRuntimeKind::Node)
    }

    pub fn start_with_runtime(runtime: &Path, script: &Path, kind: crate::js_runtime::JsRuntimeKind) -> Result<Self, String> {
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
        Ok(Self {
            child,
            stdin,
            reader,
            expected,
            seq: 0,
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
        let seq = self.next()?;
        self.send(seq, command, args)
    }
    pub fn request(&mut self, command: &str, args: &Value) -> Result<Value, String> {
        let seq = self.next()?;
        self.expected.store(seq, Ordering::Release);
        let result = (|| {
            self.send(seq, command, args)?;
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let remaining = deadline
                    .checked_duration_since(Instant::now())
                    .ok_or("tsserver request timed out")?;
                let message = self
                    .reader
                    .recv_timeout(remaining)
                    .map_err(|e| format!("tsserver request {command}: {e}"))??;
                if message["request_seq"].as_u64() == Some(u64::from(seq)) {
                    break Ok(message);
                }
            }
        })();
        self.expected.store(0, Ordering::Release);
        result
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
