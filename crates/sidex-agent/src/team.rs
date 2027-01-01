//! Native boundary for delegated work. Scope and read-only flags come from
//! the owning turn, never from the model's tool arguments.
use crate::{tools, ToolContext};
use anyhow::{bail, ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::{Read, Write},
    path::{Component, Path},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub cwd: String,
    pub name: String,
    pub arguments: HashMap<String, Value>,
    pub read_only: bool,
    pub paths: Vec<String>,
    pub expected: Option<String>,
}

#[derive(Serialize)]
pub struct Reply {
    pub output: String,
    pub version: Option<String>,
    /// A bounded local diff baseline. Never forwarded to the provider.
    pub before: Option<String>,
}

static ACTIVE: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = LazyLock::new(Default::default);
static WRITER: Mutex<()> = Mutex::new(());

pub struct Ticket {
    id: String,
    cancelled: Arc<AtomicBool>,
}

impl Ticket {
    pub fn register(id: &str) -> Result<Self> {
        let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        ensure!(
            !id.is_empty() && !active.contains_key(id),
            "Duplicate tool request"
        );
        let cancelled = Arc::new(AtomicBool::new(false));
        active.insert(id.into(), cancelled.clone());
        Ok(Self {
            id: id.into(),
            cancelled,
        })
    }

    pub fn cancel(id: &str) {
        if let Some(flag) = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).get(id) {
            flag.store(true, Ordering::Release);
        }
    }

    fn check(&self) -> Result<()> {
        ensure!(!self.cancelled.load(Ordering::Acquire), "Tool cancelled");
        Ok(())
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        ACTIVE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
    }
}

fn version(content: &str) -> String {
    let mut hasher = DefaultHasher::new();
    content.hash(&mut hasher);
    format!("{:x}", hasher.finish())
}

const SOURCE_LIMIT: usize = 5 * 1024 * 1024;

fn read(path: &Path) -> Result<String> {
    let info = fs::metadata(path)?;
    ensure!(
        info.is_file() && info.len() <= SOURCE_LIMIT as u64,
        "Expected a source file up to 5 MiB"
    );
    Ok(fs::read_to_string(path)?)
}

pub fn execute(ticket: &Ticket, req: &Request) -> Result<Reply> {
    execute_with_on_write(ticket, req, |_| {})
}

pub fn execute_with_on_write(
    ticket: &Ticket,
    req: &Request,
    on_write: impl FnOnce(&Path),
) -> Result<Reply> {
    ticket.check()?;
    let name = req.name.as_str();
    let write = matches!(name, "write_file" | "edit_file");
    ensure!(
        !req.read_only || !(write || name == "shell"),
        "Read-only task"
    );
    let _writer = write.then(|| WRITER.lock().unwrap_or_else(|e| e.into_inner()));
    let root = Path::new(&req.cwd);
    ensure!(root.is_absolute() && root.is_dir(), "Invalid workspace");
    let relative = tools::get_str(&req.arguments, "path");
    let mut file = root.to_path_buf();
    for part in Path::new(relative).components() {
        match part {
            Component::CurDir => continue,
            Component::Normal(p) if !p.eq_ignore_ascii_case(".git") => file.push(p),
            _ => bail!("Path outside task workspace"),
        }
        match fs::symlink_metadata(&file) {
            Ok(m) => ensure!(!m.is_symlink(), "Links are not allowed in task paths"),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    let ctx = ToolContext {
        cwd: req.cwd.clone(),
        token: String::new(),
    };
    let mut revision = None;
    let mut before = None;
    let output = match name {
        "read_file" => {
            let s = read(&file)?;
            revision = Some(version(&s));
            let start = tools::get_int(&req.arguments, "offset", 1).max(1) as usize - 1;
            let count = tools::get_int(&req.arguments, "limit", 0);
            let count = if count > 0 {
                count as usize
            } else {
                usize::MAX
            };
            s.lines()
                .enumerate()
                .skip(start)
                .take(count)
                .map(|(i, line)| format!("{}|{}\n", i + 1, line))
                .collect()
        }
        "edit_file" | "write_file" => {
            ensure!(
                !relative.is_empty() && req.paths.iter().any(|p| p == relative),
                "Outside assigned files"
            );
            let existed = file.try_exists()?;
            let original = if existed {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    ensure!(fs::metadata(&file)?.nlink() == 1, "Cannot edit a hard link");
                }
                let original = read(&file)?;
                ensure!(
                    Some(version(&original)) == req.expected,
                    "Conflict: read the current file before editing"
                );
                original
            } else {
                ensure!(req.expected.is_none(), "Conflict: file removed");
                String::new()
            };
            let field = if name == "edit_file" {
                "new_string"
            } else {
                "content"
            };
            let content = req
                .arguments
                .get(field)
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("Missing edit content"))?;
            ensure!(
                content.len() <= SOURCE_LIMIT,
                "Edit exceeds the 5 MiB limit"
            );
            // Build from the exact revision the worker read. Never include file
            // excerpts in errors since they can be displayed in task summaries.
            let updated = if name == "edit_file" {
                let old = tools::get_str(&req.arguments, "old_string");
                ensure!(!old.is_empty(), "Missing original text");
                let count = original.matches(old).count();
                ensure!(count > 0, "Original text not found");
                ensure!(
                    count == 1 || tools::get_bool(&req.arguments, "replace_all", false),
                    "Original text is ambiguous"
                );
                ensure!(
                    (original.len() - old.len() * count) + content.len().saturating_mul(count)
                        <= SOURCE_LIMIT,
                    "Edit exceeds the 5 MiB limit"
                );
                original.replace(old, content)
            } else {
                content.to_string()
            };
            ticket.check()?;
            if existed {
                ensure!(read(&file)? == original, "Conflict: file changed");
                ticket.check()?;
                fs::OpenOptions::new()
                    .write(true)
                    .truncate(true)
                    .open(&file)?
                    .write_all(updated.as_bytes())?;
            } else {
                if let Some(dir) = file.parent() {
                    fs::create_dir_all(dir)?;
                }
                fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&file)?
                    .write_all(updated.as_bytes())?;
            }
            on_write(&file);
            if original.len() <= 512 * 1024 {
                before = Some(original);
            }
            revision = Some(version(&updated));
            format!("Updated {relative} ({} bytes)", updated.len())
        }
        "shell" => run_shell(req, ticket)?,
        "cwd" | "list_dir" | "tree" | "glob" | "search_files" | "grep" | "git_status"
        | "git_log" | "git_diff_file" => tools::dispatch(name, &req.arguments, &ctx)?,
        _ => bail!("Tool unavailable to delegated tasks"),
    };
    Ok(Reply {
        output,
        version: revision,
        before,
    })
}

// Drain both pipes while monitoring cancellation. Do not leave watchdogs
// running after child exit (the OS may reuse process identifiers).
fn run_shell(req: &Request, ticket: &Ticket) -> Result<String> {
    let script = tools::get_str(&req.arguments, "command");
    ensure!(!script.is_empty(), "Missing command");
    let timeout =
        Duration::from_secs(tools::get_int(&req.arguments, "timeout", 30).clamp(1, 240) as u64);
    #[cfg(windows)]
    let mut cmd = Command::new("cmd");
    #[cfg(windows)]
    cmd.args(["/D", "/S", "/C", script]);
    #[cfg(not(windows))]
    let mut cmd = Command::new("sh");
    #[cfg(not(windows))]
    cmd.args(["-c", script]);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    ticket.check()?;
    let mut child = cmd
        .current_dir(&req.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let start = Instant::now();
    let (tx, rx) = std::sync::mpsc::channel();
    let drain = |mut stream: Box<dyn Read + Send>| {
        let send = tx.clone();
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = stream.by_ref().take(100_000).read_to_end(&mut bytes);
            let _ = std::io::copy(&mut stream, &mut std::io::sink());
            let _ = send.send(String::from_utf8_lossy(&bytes).into_owned());
        });
    };
    drain(Box::new(child.stdout.take().unwrap()));
    drain(Box::new(child.stderr.take().unwrap()));
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if ticket.check().is_err() || start.elapsed() >= timeout {
            #[cfg(unix)]
            // SAFETY: child is the leader of a fresh process group and has not been reaped.
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            #[cfg(windows)]
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &child.id().to_string()])
                .status();
            let _ = child.kill();
            let _ = child.wait();
            ticket.check()?;
            bail!("Command timed out");
        }
        thread::sleep(Duration::from_millis(40));
    };
    let mut out = String::new();
    for _ in 0..2 {
        out.push_str(&rx.recv_timeout(Duration::from_secs(1))?);
    }
    ensure!(status.success(), "Command failed ({status})");
    Ok(out)
}
