//! Synchronous facade for hosts (including WASM) which cannot await LSP calls.
//! Dedicated pipe workers keep blocking I/O outside request deadlines.

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::{Duration, Instant};

const MAX_FRAME: usize = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);

pub struct StdioProcess {
    child: Child,
    writer: Sender<Value>,
    reader: Receiver<Result<Value, String>>,
    next_id: u64,
    capabilities: Value,
}

fn read_frame(reader: &mut impl BufRead) -> Result<Value, String> {
    let mut length = None;
    let mut header_bytes = 0;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("language server closed stdout".into());
        }
        header_bytes += n;
        if header_bytes > 8192 {
            return Err("LSP header too large".into());
        }
        if line.trim().is_empty() {
            break;
        }
        if let Some((key, value)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("Content-Length") {
                length = Some(value.trim().parse::<usize>().map_err(|e| e.to_string())?);
            }
        }
    }
    let length = length
        .filter(|n| *n > 0 && *n <= MAX_FRAME)
        .ok_or_else(|| "invalid LSP Content-Length".to_string())?;
    let mut body = vec![0; length];
    reader.read_exact(&mut body).map_err(|e| e.to_string())?;
    serde_json::from_slice(&body).map_err(|e| e.to_string())
}

impl StdioProcess {
    pub fn start(
        name: &str,
        executable: &str,
        args: &[&str],
        root_uri: &str,
    ) -> Result<Self, String> {
        Self::start_with_workspace_capabilities(
            name,
            executable,
            args,
            root_uri,
            &json!({"workspaceFolders": true, "configuration": true}),
        )
    }

    pub(crate) fn start_with_workspace_capabilities(
        name: &str,
        executable: &str,
        args: &[&str],
        root_uri: &str,
        workspace: &Value,
    ) -> Result<Self, String> {
        let started = std::time::Instant::now();
        let failure = crate::startup_log::StartupFailure::new("lsp-stdio", started);
        log::info!(target: "sidex_navigation", "[Startup] service=lsp-stdio state=starting elapsed_ms=0");
        let mut command = Command::new(executable);
        command
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command.spawn().map_err(|e| format!("{name}: {e}"))?;
        let mut stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let (writer, outgoing) = mpsc::channel::<Value>();
        std::thread::spawn(move || {
            for message in outgoing {
                let Ok(body) = serde_json::to_vec(&message) else {
                    break;
                };
                if write!(stdin, "Content-Length: {}\r\n\r\n", body.len()).is_err()
                    || stdin.write_all(&body).is_err()
                    || stdin.flush().is_err()
                {
                    break;
                }
            }
        });
        let (incoming, reader) = mpsc::sync_channel(128);
        std::thread::spawn(move || {
            let mut stdout = BufReader::new(stdout);
            loop {
                let result = read_frame(&mut stdout);
                let failed = result.is_err();
                if incoming.send(result).is_err() || failed {
                    break;
                }
            }
        });
        // Drain stderr continuously; waiting for EOF in Drop can deadlock.
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut BufReader::new(stderr), &mut std::io::sink());
        });
        let mut client = Self {
            child,
            writer,
            reader,
            next_id: 0,
            capabilities: Value::Null,
        };
        let response = client.request("initialize", json!({
            "processId": std::process::id(), "rootUri": root_uri,
            "workspaceFolders": [{"uri": root_uri, "name": "workspace"}],
            "capabilities": {"general": {"positionEncodings": ["utf-16"]},
                "textDocument": {"completion": {"completionItem": {"snippetSupport": false}},
                    "hover": {"contentFormat": ["markdown", "plaintext"]}, "diagnostic": {"dynamicRegistration": false}},
                "workspace": workspace}
        }))?;
        client.capabilities = response.get("capabilities").cloned().unwrap_or_default();
        client.notify("initialized", json!({}))?;
        log::info!(target: "sidex_navigation", "[Startup] service=lsp-stdio state=ready elapsed_ms={}", started.elapsed().as_millis());
        failure.complete();
        Ok(client)
    }

    pub fn capabilities(&self) -> &Value {
        &self.capabilities
    }

    pub fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let mut message = json!({"jsonrpc":"2.0", "method":method});
        if !params.is_null() {
            message["params"] = params;
        }
        self.writer
            .send(message)
            .map_err(|_| "language server input closed".into())
    }

    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.request_with_timeout(method, params, DEFAULT_TIMEOUT)
    }

    pub fn request_with_timeout(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.next_id += 1;
        let id = self.next_id;
        let mut message = json!({"jsonrpc":"2.0", "id":id, "method":method});
        if !params.is_null() {
            message["params"] = params;
        }
        self.writer
            .send(message)
            .map_err(|_| "language server input closed".to_string())?;
        let deadline = Instant::now() + timeout;
        loop {
            if Instant::now() >= deadline {
                let _ = self.notify("$/cancelRequest", json!({"id":id}));
                return Err(format!("LSP request timed out: {method}"));
            }
            let message = match self
                .reader
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok(message) => message?,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let _ = self.notify("$/cancelRequest", json!({"id":id}));
                    return Err(format!("LSP request timed out: {method}"));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("language server exited".into())
                }
            };
            if let Some(server_method) = message.get("method").and_then(Value::as_str) {
                // Server-initiated requests must be answered, not mistaken for responses.
                if let Some(server_id) = message.get("id") {
                    let result = match server_method {
                        "workspace/configuration" => {
                            let n = message
                                .pointer("/params/items")
                                .and_then(Value::as_array)
                                .map_or(0, Vec::len);
                            json!(vec![Value::Null; n])
                        }
                        "workspace/workspaceFolders" => Value::Null,
                        "workspace/diagnostic/refresh" | "window/workDoneProgress/create" => {
                            Value::Null
                        }
                        _ => {
                            self.writer.send(json!({"jsonrpc":"2.0", "id":server_id, "error":{"code":-32601,"message":"Unsupported client request"}})).map_err(|_| "language server input closed".to_string())?;
                            continue;
                        }
                    };
                    self.writer
                        .send(json!({"jsonrpc":"2.0", "id":server_id,"result":result}))
                        .map_err(|_| "language server input closed".to_string())?;
                }
                continue;
            }
            if message.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if let Some(error) = message.get("error") {
                return Err(format!("LSP {method}: {error}"));
            }
            return Ok(message.get("result").cloned().unwrap_or_default());
        }
    }
}

impl Drop for StdioProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unicode_frame() {
        let body = r#"{"jsonrpc":"2.0","id":1,"result":"中文😀"}"#;
        let frame = format!("Content-Length: {}\r\n\r\n{body}", body.len());
        assert_eq!(
            read_frame(&mut frame.as_bytes()).unwrap()["result"],
            "中文😀"
        );
    }
    #[test]
    fn rejects_bad_lengths() {
        assert!(read_frame(&mut b"Content-Length: 999999999\r\n\r\n".as_slice()).is_err());
        assert!(read_frame(&mut b"Content-Length: 9\r\n\r\n{}".as_slice()).is_err());
    }
    #[cfg(unix)]
    #[test]
    fn deadline_and_exact_response_id() {
        let child = Command::new("sleep").arg("2").spawn().unwrap();
        let (writer, outgoing) = mpsc::channel();
        let (incoming, reader) = mpsc::channel();
        let mut client = StdioProcess {
            child,
            writer,
            reader,
            next_id: 0,
            capabilities: Value::Null,
        };
        incoming
            .send(Ok(json!({"jsonrpc":"2.0","id":10,"result":"wrong"})))
            .unwrap();
        incoming
            .send(Ok(json!({"jsonrpc":"2.0","id":1,"result":"right"})))
            .unwrap();
        assert_eq!(
            client
                .request_with_timeout("test", Value::Null, Duration::from_millis(100))
                .unwrap(),
            "right"
        );
        let start = Instant::now();
        assert!(client
            .request_with_timeout("test", Value::Null, Duration::from_millis(50))
            .unwrap_err()
            .contains("timed out"));
        assert!(start.elapsed() < Duration::from_secs(1));
        let outgoing: Vec<_> = outgoing.try_iter().collect();
        assert_eq!(outgoing.last().unwrap()["method"], "$/cancelRequest");
    }
    #[test]
    #[ignore = "requires the pinned native TSRS executable via SIDEX_TSRS_BINARY"]
    fn real_tsrs_hover_and_document_change() {
        let binary = std::env::var("SIDEX_TSRS_BINARY").expect("set SIDEX_TSRS_BINARY");
        let path = std::env::current_dir().unwrap();
        let root = format!("file://{}", path.display());
        let uri = format!("{root}/sidex-tsrs-test.ts");
        let mut client = StdioProcess::start("tsrs", &binary, &["--lsp", "-stdio"], &root).unwrap();
        client.notify("textDocument/didOpen", json!({"textDocument":{"uri":uri,"languageId":"typescript","version":1,"text":"const value: number = 1;\nvalue;"}})).unwrap();
        let params = json!({"textDocument":{"uri":uri},"position":{"line":1,"character":1}});
        let hover = client
            .request("textDocument/hover", params.clone())
            .unwrap();
        assert!(hover.to_string().contains("number"), "{hover}");
        client.notify("textDocument/didChange", json!({"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"const value: string = 'a';\nvalue;"}]})).unwrap();
        let hover = client.request("textDocument/hover", params).unwrap();
        assert!(hover.to_string().contains("string"), "{hover}");
        client
            .notify("textDocument/didClose", json!({"textDocument":{"uri":uri}}))
            .unwrap();
        client.request("shutdown", Value::Null).unwrap();
        client.notify("exit", Value::Null).unwrap();
    }
}
