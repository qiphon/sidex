//! Unix launch handoff using a private, per-user mailbox. An OS file lock
//! selects the window that receives forwarded requests.
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const MAX_MESSAGE: usize = 64 * 1024;
const POLL: Duration = Duration::from_millis(100);

pub struct Primary {
    _lock: File,
    root: PathBuf,
    session: PathBuf,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Drop for Primary {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        let _ = fs::remove_file(self.root.join("active"));
        let _ = fs::remove_dir_all(&self.session);
    }
}

fn unique_id() -> String {
    format!(
        "{}-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        std::process::id()
    )
}

fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", unique_id()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let result = file.write_all(bytes).and_then(|_| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

fn forward(root: &Path, message: &[u8]) -> std::io::Result<()> {
    'session: for _ in 0..30 {
        if let Ok(session_name) = fs::read_to_string(root.join("active")) {
            if !session_name.starts_with("session-")
                || !session_name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err(std::io::Error::other("invalid CLI session"));
            }
            let session = root.join(&session_name);
            let id = unique_id();
            let request = session.join(format!("{id}.request"));
            let ack = session.join(format!("{id}.ack"));
            match atomic_write(&request, message) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    thread::sleep(POLL);
                    continue;
                }
                Err(e) => return Err(e),
            }
            for _ in 0..50 {
                if let Ok(bytes) = fs::read(&ack) {
                    let _ = fs::remove_file(&ack);
                    return if bytes == [1] {
                        Ok(())
                    } else {
                        Err(std::io::Error::other("running SideX rejected CLI request"))
                    };
                }
                // A previous process may have exited while a new one acquired
                // the lock. Retry only when our unprocessed request can be removed.
                if fs::read_to_string(root.join("active")).ok().as_deref()
                    != Some(session_name.as_str())
                {
                    if fs::remove_file(&request).is_ok() {
                        continue 'session;
                    }
                    return Err(std::io::Error::other(
                        "SideX restarted before acknowledging the CLI request",
                    ));
                }
                thread::sleep(POLL);
            }
            let _ = fs::remove_file(&request);
            return Err(std::io::Error::other(
                "running SideX did not acknowledge CLI request",
            ));
        }
        thread::sleep(POLL);
    }
    Err(std::io::Error::other(
        "running SideX did not publish a CLI session",
    ))
}

pub fn claim_or_forward(home: &Path, message: &[u8]) -> std::io::Result<Option<Primary>> {
    if message.len() > MAX_MESSAGE {
        return Err(std::io::Error::other("CLI request too large"));
    }
    let primary = try_claim(home)?;
    if primary.is_none() {
        forward(&home.join(".sidex-cli"), message)?;
    }
    Ok(primary)
}

/// The new executable may run before the old one releases its mailbox.
/// Wait briefly for ownership, but never forward the restart to the old process.
pub fn claim_after_update(home: &Path) -> std::io::Result<Option<Primary>> {
    for _ in 0..50 {
        if let Some(primary) = try_claim(home)? {
            return Ok(Some(primary));
        }
        thread::sleep(POLL);
    }
    Ok(None)
}

/// Claim the mailbox if available, leaving any running window untouched.
pub fn try_claim(home: &Path) -> std::io::Result<Option<Primary>> {
    let root = home.join(".sidex-cli");
    match fs::DirBuilder::new().mode(0o700).create(&root) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let metadata = fs::symlink_metadata(&root)?;
    if !metadata.is_dir()
        || metadata.permissions().mode() & 0o077 != 0
        || metadata.uid() != fs::metadata(home)?.uid()
    {
        return Err(std::io::Error::other(
            "CLI directory must be private and owned by the user",
        ));
    }
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(root.join("instance.lock"))?;
    match lock.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
        Err(std::fs::TryLockError::Error(e)) => return Err(e),
    }
    // An abnormal exit may leave a previous session marker. Publish only the
    // fresh generation so it cannot receive requests intended for this editor.
    let _ = fs::remove_file(root.join("active"));
    let name = format!("session-{}", unique_id());
    let session = root.join(&name);
    fs::DirBuilder::new().mode(0o700).create(&session)?;
    atomic_write(&root.join("active"), name.as_bytes())?;
    Ok(Some(Primary {
        _lock: lock,
        root,
        session,
        stop: Arc::new(AtomicBool::new(false)),
        thread: None,
    }))
}

impl Primary {
    /// Messages can queue in the published mailbox during single-threaded setup.
    pub fn listen(mut self, receive: impl Fn(Vec<u8>) -> bool + Send + 'static) -> Self {
        let stopped = Arc::clone(&self.stop);
        let mailbox = self.session.clone();
        self.thread = Some(thread::spawn(move || {
            while !stopped.load(Ordering::Acquire) {
                if let Ok(entries) = fs::read_dir(&mailbox) {
                    let mut requests: Vec<_> = entries
                        .flatten()
                        .map(|entry| entry.path())
                        .filter(|path| path.extension().is_some_and(|ext| ext == "request"))
                        .collect();
                    requests.sort();
                    for path in requests {
                        let mut data = Vec::new();
                        let accepted = File::open(&path)
                            .and_then(|file| {
                                file.take((MAX_MESSAGE + 1) as u64).read_to_end(&mut data)
                            })
                            .is_ok()
                            && data.len() <= MAX_MESSAGE
                            && receive(data);
                        let _ = fs::remove_file(&path);
                        let _ = atomic_write(&path.with_extension("ack"), &[u8::from(accepted)]);
                    }
                }
                thread::sleep(POLL);
            }
        }));
        self
    }
}
