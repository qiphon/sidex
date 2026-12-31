//! Each CLI workbench runs in its own process. Coordinate only processes
//! running the same installation, without trusting PIDs or killing processes.
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, TryLockError},
    io::{self, ErrorKind, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tempfile::{Builder, NamedTempFile, TempDir};

pub struct Window {
    root: PathBuf,
    member: NamedTempFile,
}

pub struct Request {
    pub id: String,
    pub answered: bool,
    pub close: bool,
}

/// Keep this guard through installation. The OS releases both the installation
/// lock and the window's membership lock even on an abnormal process exit.
pub struct Install {
    root: PathBuf,
    session: TempDir,
    peers: Vec<PathBuf>,
    owner: PathBuf,
    _gate: InstallLock,
}

/// Explicitly unlock before closing the descriptor. On Unix another thread
/// may be between fork and exec and still hold a copy of our descriptor.
pub struct InstallLock(File);

impl Drop for InstallLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

fn gate(root: &Path) -> io::Result<File> {
    File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join("install.lock"))
}

fn name(path: &Path) -> &str {
    // All member and session names are generated locally with ASCII prefixes.
    path.file_name().unwrap().to_str().unwrap()
}

fn live(path: &Path) -> io::Result<bool> {
    let file = match File::options().read(true).write(true).open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    match file.try_lock() {
        Ok(()) => {
            let _ = fs::remove_file(path);
            Ok(false)
        }
        Err(TryLockError::WouldBlock) => Ok(true),
        Err(TryLockError::Error(e)) => Err(e),
    }
}

impl Window {
    pub fn register(data_dir: &Path, executable: &Path) -> io::Result<Self> {
        let key = Sha256::digest(executable.as_os_str().as_encoded_bytes());
        let root = data_dir.join("update-windows").join(hex::encode(key));
        fs::create_dir_all(&root)?;
        // Never let an old executable join halfway through replacement.
        let lock = gate(&root)?;
        lock.try_lock_shared()?;
        let _registration = InstallLock(lock);
        let member = Builder::new().prefix("window-").tempfile_in(&root)?;
        member.as_file().try_lock()?;
        Ok(Self { root, member })
    }

    fn exclusive(&self) -> io::Result<(InstallLock, Vec<PathBuf>)> {
        let lock = gate(&self.root)?;
        lock.try_lock().map_err(|err| match err {
            TryLockError::WouldBlock => {
                io::Error::other("其他窗口正在启动或安装更新，请稍后重试。")
            }
            TryLockError::Error(e) => e,
        })?;
        let lock = InstallLock(lock);
        let mut peers = Vec::new();
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let path = entry.path();
            if entry.file_name().to_string_lossy().starts_with("window-")
                && path != self.member.path()
                && entry.file_type()?.is_file()
                && live(&path)?
            {
                peers.push(path);
            }
        }
        Ok((lock, peers))
    }

    /// Background staging has no permission to close other workbenches.
    pub fn single_window_install(&self) -> io::Result<InstallLock> {
        let (lock, peers) = self.exclusive()?;
        if !peers.is_empty() {
            return Err(io::Error::other(
                "请使用“重启以更新”同时关闭所有 SideX 窗口。",
            ));
        }
        Ok(lock)
    }

    pub fn begin(&self) -> io::Result<Install> {
        let (lock, peers) = self.exclusive()?;
        let session = Builder::new().prefix("run-").tempdir_in(&self.root)?;
        let owner = self.member.path().to_owned();
        let mut request = NamedTempFile::new_in(&self.root)?;
        write!(request, "{}\n{}", name(session.path()), name(&owner))?;
        request.persist(self.root.join("active"))?;
        Ok(Install {
            root: self.root.clone(),
            session,
            peers,
            owner,
            _gate: lock,
        })
    }

    pub fn pending(&self) -> io::Result<Option<Request>> {
        let active = match fs::read_to_string(self.root.join("active")) {
            Ok(s) => s,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        // A leftover marker alone (for example after a crash) is not an
        // instruction to close. Only an exclusive installer can issue one.
        let lock = gate(&self.root)?;
        match lock.try_lock_shared() {
            Ok(()) => {
                lock.unlock()?;
                return Ok(None);
            }
            Err(TryLockError::WouldBlock) => {}
            Err(TryLockError::Error(err)) => return Err(err),
        }
        let Some((id, owner)) = active.split_once('\n') else {
            return Ok(None);
        };
        let valid = |s: &str| s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
        if !id.starts_with("run-")
            || !owner.starts_with("window-")
            || !valid(id)
            || !valid(owner)
            || !live(&self.root.join(owner))?
        {
            return Ok(None);
        }
        let session = self.root.join(id);
        if !session.is_dir() {
            return Ok(None);
        }
        let me = name(self.member.path());
        let ready = session.join(me).exists();
        Ok(Some(Request {
            id: id.to_owned(),
            answered: ready || session.join("veto").exists(),
            close: owner != me && ready && session.join("close").exists(),
        }))
    }

    pub fn respond(&self, id: &str, ready: bool) -> io::Result<()> {
        let request = self
            .pending()?
            .filter(|r| r.id == id)
            .ok_or_else(|| io::Error::other("本次更新请求已结束。"))?;
        let reply = if ready {
            name(self.member.path())
        } else {
            "veto"
        };
        File::create(self.root.join(request.id).join(reply))?;
        Ok(())
    }
}

impl Install {
    pub async fn wait_for_windows(&self, timeout: Duration) -> io::Result<()> {
        let session = self.session.path();
        let mut peers = self.peers.clone();
        let deadline = tokio::time::Instant::now() + timeout;
        let mut closing = false;
        loop {
            if session.join("veto").try_exists()? {
                return Err(io::Error::other(
                    "有窗口含未保存的修改或无法保存状态，请保存后重试。",
                ));
            }
            for i in (0..peers.len()).rev() {
                if !live(&peers[i])? {
                    peers.swap_remove(i);
                }
            }
            if !closing
                && session.join(name(&self.owner)).try_exists()?
                && peers.iter().all(|p| session.join(name(p)).exists())
            {
                // Phase two begins only after every live workbench has agreed.
                File::create(session.join("close"))?;
                closing = true;
            }
            if closing && peers.is_empty() {
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(io::Error::new(
                    ErrorKind::TimedOut,
                    "等待 SideX 窗口响应或退出超时，请保存并关闭其他窗口后重试。",
                ));
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    }
}

impl Drop for Install {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.root.join("active"));
    }
}
