//! `SideX` opens a separate process for each project. Keep messages (including
//! prompts and approval details) in memory and discover peers via per-user
//! leases. A lease belongs to one process lifetime, not a reusable PID.
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    future::Future,
    io::{self, Error, ErrorKind},
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Semaphore,
    task::JoinHandle,
    time::timeout,
};
use uuid::Uuid;

const MAX_FRAME: usize = 16 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Serialize)]
pub struct PeerList {
    pub local: String,
    pub hosts: Vec<String>,
    pub editors: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct Address {
    port: u16,
    secret: String,
}

#[derive(Serialize, Deserialize)]
enum Request {
    Dispatch { client: String, request: Value },
    Dirty([u8; 32]),
}

type Reply = Result<Value, String>;
type DirtyFiles = Arc<RwLock<HashSet<[u8; 32]>>>;

pub struct Peer {
    root: PathBuf,
    id: String,
    _lease: File,
    listener: JoinHandle<()>,
    dirty: DirtyFiles,
    claims: Mutex<HashMap<String, Arc<File>>>,
}

fn directory(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(path)?;
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() {
        return Err(Error::other("Invalid peer registry"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let home = std::env::var_os("HOME").ok_or_else(|| Error::other("Missing home"))?;
        if meta.mode() & 0o077 != 0 || meta.uid() != fs::metadata(home)?.uid() {
            return Err(Error::other(
                "Peer registry must be private and owned by the user",
            ));
        }
    }
    Ok(())
}

fn acquire(path: &Path) -> io::Result<Option<File>> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(e)) => Err(e),
    }
}

fn valid(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn clear(root: &Path, id: &str) {
    for ext in ["json", "editor", "host", "lease"] {
        let _ = fs::remove_file(root.join(format!("{id}.{ext}")));
    }
}

fn path_hash(path: &Path) -> [u8; 32] {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let name = resolved.to_string_lossy();
    #[cfg(any(windows, target_os = "macos"))]
    let name = name.to_lowercase();
    Sha256::digest(name.as_bytes()).into()
}

impl Peer {
    pub async fn listen<F, Fut>(root: PathBuf, handler: F) -> io::Result<Self>
    where
        F: Fn(String, Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Reply> + Send + 'static,
    {
        directory(&root)?;
        directory(&root.join("locks"))?;
        let id = Uuid::new_v4().simple().to_string();
        let lease = acquire(&root.join(format!("{id}.lease")))?
            .ok_or_else(|| Error::other("Duplicate peer"))?;
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let address = Address {
            port: socket.local_addr()?.port(),
            secret: Uuid::new_v4().to_string(),
        };
        let dirty = DirtyFiles::default();
        // Publish the address atomically after the listener and lease are ready.
        let pending = root.join(format!("{id}.tmp"));
        fs::write(root.join(format!("{id}.editor")), [])?;
        fs::write(&pending, serde_json::to_vec(&address)?)?;
        fs::rename(pending, root.join(format!("{id}.json")))?;
        let handler = Arc::new(handler);
        let requests = Arc::new(Semaphore::new(32));
        let state = dirty.clone();
        let listener = tokio::spawn(async move {
            while let Ok((mut stream, _)) = socket.accept().await {
                let Ok(permit) = requests.clone().try_acquire_owned() else {
                    continue;
                };
                let secret = address.secret.clone();
                let dirty = state.clone();
                let handler = handler.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let _ = timeout(IO_TIMEOUT, async {
                        authenticate(&mut stream, &secret, true).await?;
                        let reply: Reply = match receive(&mut stream).await? {
                            Request::Dirty(path) => Ok(Value::Bool(
                                dirty
                                    .read()
                                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                                    .contains(&path),
                            )),
                            Request::Dispatch { client, request } => {
                                if !valid(&client)
                                    || matches!(request["type"].as_str(), Some("start" | "resume"))
                                {
                                    Err("Invalid remote task request".into())
                                } else {
                                    handler(client, request).await
                                }
                            }
                        };
                        send(&mut stream, &reply).await
                    })
                    .await;
                });
            }
        });
        Ok(Self {
            root,
            id,
            _lease: lease,
            listener,
            dirty,
            claims: Mutex::default(),
        })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn host(&self, ready: bool) -> io::Result<()> {
        let file = self.root.join(format!("{}.host", self.id));
        if ready {
            fs::write(file, [])
        } else {
            self.claims
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clear();
            let _ = fs::remove_file(file);
            Ok(())
        }
    }

    pub fn close_editor(&self) {
        let _ = fs::remove_file(self.root.join(format!("{}.editor", self.id)));
        self.dirty(Vec::new());
    }

    fn live(&self, id: &str) -> io::Result<bool> {
        if !valid(id) {
            return Ok(false);
        }
        if id == self.id {
            return Ok(true);
        }
        // Reap crashed hosts. A lock released by the OS is definitive even
        // when a previous instance left an address or a host marker behind.
        if let Some(_stale) = acquire(&self.root.join(format!("{id}.lease")))? {
            clear(&self.root, id);
            return Ok(false);
        }
        Ok(true)
    }

    pub fn list(&self) -> io::Result<PeerList> {
        let mut list = PeerList {
            local: self.id.clone(),
            hosts: Vec::new(),
            editors: Vec::new(),
        };
        for entry in fs::read_dir(&self.root)? {
            let path = entry?.path();
            if path.extension().is_none_or(|s| s != "json") {
                continue;
            }
            let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !self.live(id)? {
                continue;
            }
            if path.with_extension("host").is_file() {
                list.hosts.push(id.to_string());
            }
            if path.with_extension("editor").is_file() {
                list.editors.push(id.to_string());
            }
        }
        list.hosts.sort();
        list.editors.sort();
        Ok(list)
    }

    async fn exchange(&self, id: &str, message: &Request) -> io::Result<Reply> {
        if !self.live(id)? {
            return Err(Error::other("Task host has exited"));
        }
        let address: Address =
            serde_json::from_slice(&fs::read(self.root.join(format!("{id}.json")))?)?;
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, address.port)).await?;
        stream.set_nodelay(true)?;
        authenticate(&mut stream, &address.secret, false).await?;
        send(&mut stream, message).await?;
        receive(&mut stream).await
    }

    pub async fn call(&self, id: &str, request: Value) -> Reply {
        let message = Request::Dispatch {
            client: self.id.clone(),
            request,
        };
        timeout(IO_TIMEOUT, self.exchange(id, &message))
            .await
            .map_err(|_| "Task host timeout")?
            .map_err(|_| "Cannot connect to task host")?
    }

    pub fn dirty(&self, paths: Vec<String>) {
        *self
            .dirty
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = paths
            .into_iter()
            .map(|s| path_hash(Path::new(&s)))
            .collect();
    }

    pub async fn require_clean(&self, path: &Path) -> Result<(), String> {
        let hash = path_hash(path);
        let unknown = "无法检查其他窗口的未保存更改，已阻止写入";
        for id in self.list().map_err(|_| unknown)?.editors {
            let dirty = if id == self.id {
                self.dirty
                    .read()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .contains(&hash)
            } else {
                timeout(
                    Duration::from_secs(2),
                    self.exchange(&id, &Request::Dirty(hash)),
                )
                .await
                .map_err(|_| unknown)?
                .map_err(|_| unknown)?
                .map_err(|_| unknown)?
                .as_bool()
                .ok_or(unknown)?
            };
            if dirty {
                return Err("文件在编辑器窗口有未保存的更改，已阻止写入".into());
            }
        }
        Ok(())
    }

    pub fn lock_write(&self, path: &Path) -> Result<File, String> {
        let key = Sha256::digest(path_hash(path));
        let path = self.root.join("locks").join(format!("{key:x}.file"));
        acquire(&path)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "另一窗口正在修改此文件，请稍后重试".to_owned())
    }

    // List/discard take a transient guard. Hosts pin the same lock until
    // all durable writes and the final commit have completed.
    pub fn lock_session(&self, session: &str) -> io::Result<Option<File>> {
        if session.is_empty() {
            return Err(Error::other("Missing session"));
        }
        // Leave the empty lock inode in place. Removing it while a concurrent
        // process is acquiring the old inode would admit two owners.
        let path = self
            .root
            .join("locks")
            .join(format!("{:x}.session", Sha256::digest(session.as_bytes())));
        acquire(&path)
    }

    pub fn claim(&self, session: &str) -> io::Result<bool> {
        let Some(lock) = self.lock_session(session)? else {
            return Ok(false);
        };
        self.claims
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(session.to_owned(), Arc::new(lock));
        Ok(true)
    }

    pub fn owned(&self, session: &str) -> Result<Arc<File>, String> {
        self.claims
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(session)
            .cloned()
            .ok_or_else(|| "该窗口未持有此会话的协作锁".to_owned())
    }

    pub fn release(&self, session: &str) {
        self.claims
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(session);
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.listener.abort();
        clear(&self.root, &self.id);
    }
}

// Mutual proof of the private discovery key before sending any application
// data, including on a stale port re-used by a different local process.
async fn authenticate(stream: &mut TcpStream, secret: &str, server: bool) -> io::Result<()> {
    let nonce = Uuid::new_v4();
    let mut challenge = [0; 16];
    stream.write_all(nonce.as_bytes()).await?;
    stream.read_exact(&mut challenge).await?;
    let tag = |server: bool, first: &[u8], second: &[u8]| {
        let mut code =
            Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
        code.update(&[u8::from(server)]);
        code.update(first);
        code.update(second);
        code
    };
    let proof = tag(server, nonce.as_bytes(), &challenge)
        .finalize()
        .into_bytes();
    stream.write_all(&proof).await?;
    let mut other = [0; 32];
    stream.read_exact(&mut other).await?;
    tag(!server, &challenge, nonce.as_bytes())
        .verify_slice(&other)
        .map_err(|_| Error::new(ErrorKind::PermissionDenied, "Untrusted peer"))
}

async fn send(stream: &mut TcpStream, value: &impl Serialize) -> io::Result<()> {
    let payload = serde_json::to_vec(value)?;
    if payload.len() > MAX_FRAME {
        return Err(Error::other("Message too large"));
    }
    let size = u32::try_from(payload.len()).map_err(|_| Error::other("Message too large"))?;
    stream.write_u32(size).await?;
    stream.write_all(&payload).await
}

async fn receive<T: serde::de::DeserializeOwned>(stream: &mut TcpStream) -> io::Result<T> {
    let size = stream.read_u32().await? as usize;
    if size > MAX_FRAME {
        return Err(Error::other("Message too large"));
    }
    let mut payload = vec![0; size];
    stream.read_exact(&mut payload).await?;
    Ok(serde_json::from_slice(&payload)?)
}

#[cfg(test)]
#[path = "team_peer_tests.rs"]
mod tests;
