//! One private receipt per invocation. The editor owns its lock even if the
//! forwarding child has already exited. Process death automatically releases it.
use std::{
    collections::hash_map::RandomState,
    fs::{self, File},
    hash::{BuildHasher, Hasher},
    io::{self, Read, Write},
    path::PathBuf,
};

pub const WAIT_ID: &str = "SIDEX_CLI_WAIT_ID";

fn directory(id: &str) -> io::Result<PathBuf> {
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(io::Error::other("invalid wait id"));
    }
    Ok(std::env::temp_dir().join(format!("sidex-wait-{id}")))
}

pub struct Ticket {
    id: String,
    root: PathBuf,
}

impl Ticket {
    pub fn create() -> io::Result<Self> {
        let random = || RandomState::new().build_hasher().finish();
        let id = format!("{:016x}{:016x}", random(), random());
        let root = directory(&id)?;
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&root)?;
        Ok(Self { id, root })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn claimed(&self) -> bool {
        self.root.join("ready").exists()
    }

    pub fn result(&self) -> io::Result<Option<bool>> {
        if !self.claimed() {
            return Ok(None);
        }
        let mut receipt = File::open(self.root.join("status"))?;
        match receipt.try_lock_shared() {
            Err(fs::TryLockError::WouldBlock) => return Ok(None),
            Err(fs::TryLockError::Error(e)) => return Err(e),
            Ok(()) => {}
        }
        let mut byte = [0];
        Ok(Some(receipt.read(&mut byte)? == 1 && byte == [1]))
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.root.join("ready"));
        let _ = fs::remove_file(self.root.join("status"));
        let _ = fs::remove_dir(&self.root);
    }
}

pub struct Receiver(File);

impl Receiver {
    pub fn claim(id: &str) -> io::Result<Self> {
        let root = directory(id)?;
        if !fs::symlink_metadata(&root)?.is_dir() {
            return Err(io::Error::other("invalid wait directory"));
        }
        let receipt = File::create_new(root.join("status"))?;
        receipt.try_lock()?;
        File::create_new(root.join("ready"))?;
        Ok(Self(receipt))
    }

    pub fn finish(mut self, success: bool) -> io::Result<()> {
        self.0.write_all(&[u8::from(success)])
    }
}
