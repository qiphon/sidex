//! Encrypted V2 file sets. Only the small authenticated index appears in history.
//! A volume packs many files, so a large extension does not require one request per file.
use super::{
    runtime::random_id,
    snapshot::cipher,
    v2::{checked, secret_key},
    v2_archive::{open, seal, MAX_CONFIG_BACKUP},
};
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    ffi::OsString,
    fs,
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
};

pub(super) mod incremental;
mod restore;
pub use restore::Preview;

pub const MAGIC: &[u8; 8] = b"SDXSET2\0";
const VOLUME: usize = 12 * 1024 * 1024;
const MAX_INDEX: usize = 128 * 1024 * 1024;
const MAX_ENTRIES: usize = 500_000;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Options {
    pub settings: bool,
    pub extensions: bool,
    pub folders: Vec<PathBuf>,
    pub interval_minutes: u32,
    #[serde(default = "default_retention")]
    pub retention_count: u32,
}
fn default_retention() -> u32 {
    10
}
impl Default for Options {
    fn default() -> Self {
        Self {
            settings: true,
            extensions: true,
            folders: vec![],
            interval_minutes: 5,
            retention_count: default_retention(),
        }
    }
}
impl Options {
    pub fn validate(&self) -> Result<(), String> {
        if !(1..=525_600).contains(&self.interval_minutes) {
            return Err("自动备份间隔应为 1 至 525600 分钟".into());
        }
        if self.retention_count > 1000 {
            return Err("历史备份保留数量应为 0 至 1000，0 表示不限".into());
        }
        if !self.settings && !self.extensions && self.folders.is_empty() {
            return Err("请至少选择一个备份项目".into());
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct Sources {
    pub(super) root: PathBuf,
    pub(super) extensions: PathBuf,
    pub(super) bundled: Vec<PathBuf>,
    pub(super) legacy: Option<PathBuf>,
    pub(super) folders: Vec<PathBuf>,
    pub(super) excluded: Vec<String>,
}
impl Sources {
    pub fn new(root: PathBuf, extensions: PathBuf, folders: Vec<PathBuf>) -> Self {
        Self {
            root,
            extensions,
            folders,
            bundled: vec![],
            legacy: None,
            excluded: vec![],
        }
    }
    pub(super) fn check_folder(&self, folder: &Path) -> Result<(), String> {
        if !folder.is_absolute()
            || folder.file_name().is_none()
            || !folder.is_dir()
            || folder.to_str().is_none()
        {
            return Err("请选择可读取的普通文件夹".into());
        }
        for root in [&self.root, &self.extensions]
            .into_iter()
            .chain(&self.bundled)
            .chain(&self.legacy)
        {
            let root = root.canonicalize().unwrap_or_else(|_| root.clone());
            if root.starts_with(folder) || folder.starts_with(root) {
                return Err("不能选择 SideX 数据目录、扩展目录或它们的上级目录".into());
            }
        }
        Ok(())
    }
}
pub(super) fn path_id(path: &Path) -> String {
    format!(
        "{:x}",
        Sha256::digest(path.to_string_lossy().to_lowercase().as_bytes())
    )
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Settings,
    Extensions,
    Bundled,
    Folders,
}
#[derive(Serialize, Deserialize)]
struct Entry {
    kind: Kind,
    path: String,
    size: u64,
    sha256: String,
    executable: bool,
    directory: bool,
}
#[derive(Serialize, Deserialize)]
struct Index {
    id: String,
    files: Vec<Entry>,
    parts: Vec<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    layout: Option<incremental::Layout>,
}

pub struct Snapshot {
    files: Vec<Entry>,
    // Local paths must never be serialized into the cloud index.
    paths: Vec<(PathBuf, String)>,
    // Only multi-block files need additional hashes. Small files use Entry.sha256.
    blocks: HashMap<usize, Vec<String>>,
    pub(super) skipped: usize,
}

fn config_path(path: &str, directory: bool) -> bool {
    let mut parts = path.split('/');
    let first = parts.next().unwrap_or_default();
    let name = path.rsplit('/').next().unwrap_or_default();
    if matches!(
        name,
        "auth.json" | "credentials.json" | "secrets.json" | "storage.json" | ".env"
    ) || name.starts_with("state.vscdb")
        || path.split('/').any(|s| {
            matches!(
                s,
                "workspaceStorage"
                    | "History"
                    | "CachedData"
                    | "logs"
                    | "backups"
                    | "Backups"
                    | "Cache"
            )
        })
    {
        return false;
    }
    if let Some((_, suffix)) = path.split_once("/globalStorage/") {
        // Only traverse the publisher.extension directory and its known config files.
        if directory {
            if suffix.contains('/') || !suffix.contains('.') {
                return false;
            }
        } else if suffix.matches('/').count() > 1
            || !matches!(name, "settings.json" | "config.json" | "preferences.json")
        {
            return false;
        }
    }
    match first {
        "UserData" | "data" => matches!(
            parts.next(),
            None | Some(
                "User"
                    | "profiles.json"
                    | "argv.json"
                    | "settings.json"
                    | "languagepacks.json"
                    | "locale.json"
            )
        ),
        "rules" | "skills" | "snippets" | "profiles" | "prompts" | "agents" | "themes"
        | "keymaps" | "config" => true,
        _ => {
            !path.contains('/')
                && matches!(
                    first,
                    "settings.json"
                        | "keybindings.json"
                        | "argv.json"
                        | "locale.json"
                        | "profiles.json"
                        | "hooks.json"
                        | "mcp-servers.json"
                        | "mcp.json"
                        | "providers.json"
                        | "models.json"
                        | "layout.json"
                        | "tasks.json"
                        | "config.json"
                        | "extensions.json"
                )
        }
    }
}
fn sanitize(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|k, _| {
                let name = k.to_ascii_lowercase().replace(['.', '-', '_'], "");
                !(secret_key(k)
                    || matches!(name.as_str(), "env" | "headers")
                    || name.ends_with("token")
                    || ["secret", "bearer", "passphrase", "appkey", "cookie"]
                        .iter()
                        .any(|word| name.contains(word)))
            });
            for v in map.values_mut() {
                sanitize(v);
            }
        }
        Value::Array(entries) => entries.iter_mut().for_each(sanitize),
        _ => (),
    }
}
fn json_config(kind: Kind, path: &str) -> bool {
    kind == Kind::Settings
        && Path::new(path)
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| {
                ext.eq_ignore_ascii_case("json") || ext.eq_ignore_ascii_case("jsonc")
            })
}
trait ReadSeek: Read + std::io::Seek {}
impl<T: Read + std::io::Seek> ReadSeek for T {}
fn input(kind: Kind, root: &Path, path: &str) -> Result<Box<dyn ReadSeek>, String> {
    let source = checked(root, path)?;
    if !source.is_file() {
        return Err("备份文件已变更".into());
    }
    if json_config(kind, path) {
        let mut v = super::runtime::read_json(&source)?;
        sanitize(&mut v);
        return Ok(Box::new(Cursor::new(
            serde_json::to_vec_pretty(&v).map_err(|_| "无法序列化用户配置")?,
        )));
    }
    Ok(Box::new(
        fs::File::open(source).map_err(|_| "无法读取备份文件")?,
    ))
}
fn hash(mut reader: impl Read) -> Result<(u64, String), String> {
    let mut h = Sha256::new();
    let size = std::io::copy(&mut reader, &mut h).map_err(|_| "读取备份文件失败")?;
    Ok((size, format!("{:x}", h.finalize())))
}
fn compress(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder
        .write_all(data)
        .and_then(|()| encoder.finish())
        .map_err(|_| "压缩备份失败".into())
}
fn decompress(data: &[u8], limit: usize) -> Result<Vec<u8>, String> {
    let mut out = vec![];
    ZlibDecoder::new(data)
        .take(limit as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|_| "备份数据损坏")?;
    if out.len() > limit {
        return Err("备份数据超出限制".into());
    }
    Ok(out)
}

fn sorted_names(dir: &Path) -> Result<Vec<OsString>, String> {
    let mut names = fs::read_dir(dir)
        .map_err(|_| "无法访问备份目录")?
        .map(|e| e.map(|e| e.file_name()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "无法读取备份目录")?;
    names.sort();
    Ok(names)
}

impl Snapshot {
    pub fn collect(s: &Sources, settings: bool, extensions: bool) -> Result<Self, String> {
        let mut snap = Self {
            files: vec![],
            paths: vec![],
            blocks: HashMap::new(),
            skipped: 0,
        };
        if settings {
            snap.walk(s, &s.root, Kind::Settings, "")?;
        }
        if extensions {
            snap.walk(s, &s.extensions, Kind::Extensions, "")?;
            if let Some(legacy) = s.legacy.as_ref().filter(|p| *p != &s.extensions) {
                snap.walk(s, legacy, Kind::Extensions, "")?;
            }
            for (i, dir) in s.bundled.iter().enumerate() {
                snap.walk(s, dir, Kind::Bundled, &format!("builtin-{i}/"))?;
            }
        }
        for (i, dir) in s.folders.iter().enumerate() {
            let actual = dir
                .canonicalize()
                .map_err(|_| "指定文件夹不可用，请检查路径和访问权限")?;
            if actual != *dir {
                return Err("指定文件夹位置变化，请重新选择".into());
            }
            s.check_folder(dir)?;
            let name = dir
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or("无效的文件夹名称")?;
            let label = format!("{}-{name}", i + 1);
            checked(dir, &label)?;
            snap.files.push(Entry {
                kind: Kind::Folders,
                path: label.clone(),
                size: 0,
                sha256: String::new(),
                directory: true,
                executable: false,
            });
            snap.paths.push((dir.clone(), String::new()));
            snap.walk(s, dir, Kind::Folders, &format!("{label}/"))?;
        }
        if snap.files.is_empty() && snap.skipped > 0 {
            return Err("没有可备份的内容，请检查备份范围是否只包含符号链接或已排除的文件".into());
        }
        Ok(snap)
    }
    fn walk(&mut self, s: &Sources, root: &Path, kind: Kind, prefix: &str) -> Result<(), String> {
        // Optional sources may be absent or linked to another installation.
        // Inspect the link itself, including dangling links and link cycles.
        match fs::symlink_metadata(root) {
            Err(e) if kind != Kind::Folders && e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(())
            }
            Ok(meta) if super::v2::is_link(&meta) && kind != Kind::Folders => {
                self.skipped += 1;
                return Ok(());
            }
            Ok(meta) if meta.is_dir() && !super::v2::is_link(&meta) => {}
            _ => return Err("无法读取备份目录".into()),
        }
        let mut names = sorted_names(root)?;
        if kind == Kind::Extensions && root != s.extensions {
            // Only extensions actually collected from the current installation
            // take precedence. Never probe through a skipped source link.
            let installed: std::collections::HashSet<_> = self
                .files
                .iter()
                .filter(|f| f.kind == Kind::Extensions && !f.path.contains('/'))
                .map(|f| f.path.as_str())
                .collect();
            names.retain(|n| !n.to_str().is_some_and(|n| installed.contains(n)));
        }

        // Preserve sorted depth-first order for the snapshot digest without
        // using the call stack or imposing a second limit on valid V2 paths.
        let mut stack = vec![(String::new(), names.into_iter())];
        while let Some((dir, names)) = stack.last_mut() {
            let Some(name) = names.next() else {
                stack.pop();
                continue;
            };
            let name = name.to_str().ok_or("不支持的文件名编码")?;
            let path = if dir.is_empty() {
                name.to_owned()
            } else {
                format!("{dir}/{name}")
            };
            let local = root.join(&path);
            let meta = fs::symlink_metadata(&local).map_err(|_| "无法读取文件属性")?;
            if kind == Kind::Settings && !config_path(&path, meta.is_dir()) {
                continue;
            }
            if super::v2::is_link(&meta)
                || !(meta.is_file() || meta.is_dir())
                || (!s.excluded.is_empty() && s.excluded.contains(&path_id(&local)))
            {
                self.skipped += 1;
                continue;
            }
            let checked_path = checked(root, &path)?;
            if !prefix.is_empty() && !super::v2::relative(&format!("{prefix}{path}")) {
                return Err("备份文件路径过长".into());
            }
            let directory = meta.is_dir();
            let (size, sha256) = if directory {
                (0, String::new())
            } else {
                let mut input = input(kind, root, &path)?;
                // Sanitizing and pretty-printing JSON can change its block count.
                let size = if json_config(kind, &path) {
                    let size = input
                        .seek(std::io::SeekFrom::End(0))
                        .map_err(|_| "无法读取配置长度")?;
                    input.rewind().map_err(|_| "无法读取配置")?;
                    size
                } else {
                    meta.len()
                };
                if size > incremental::BLOCK as u64 {
                    let (size, digest, blocks) = incremental::hash_blocks(input)?;
                    self.blocks.insert(self.files.len(), blocks);
                    (size, digest)
                } else {
                    let (size, digest) = hash(input)?;
                    if size > incremental::BLOCK as u64 {
                        return Err("文件在备份期间已更改，请重试".into());
                    }
                    (size, digest)
                }
            };
            #[cfg(unix)]
            let executable = {
                use std::os::unix::fs::PermissionsExt;
                meta.permissions().mode() & 0o111 != 0 && !directory
            };
            #[cfg(not(unix))]
            let executable = false;
            if self.files.len() >= MAX_ENTRIES {
                return Err("文件数量超过单次备份上限".into());
            }
            self.files.push(Entry {
                kind,
                path: format!("{prefix}{path}"),
                size,
                sha256,
                executable,
                directory,
            });
            self.paths.push((root.to_owned(), path.clone()));
            if directory {
                stack.push((path, sorted_names(&checked_path)?.into_iter()));
            }
        }
        Ok(())
    }
    pub fn coverage(&self) -> Value {
        let categories = [
            ("settings", Kind::Settings),
            ("extensions", Kind::Extensions),
            ("folders", Kind::Folders),
        ]
        .map(|(id, kind)| {
            let mut count = 0;
            let mut bytes = 0;
            for f in &self.files {
                if !f.directory
                    && (f.kind == kind || (kind == Kind::Extensions && f.kind == Kind::Bundled))
                {
                    count += 1;
                    bytes += f.size;
                }
            }
            json!({"id":id,"count":count,"bytes":bytes})
        });
        json!({"schemaVersion":2,"categories":categories,"excluded":self.skipped})
    }
    pub fn digest(&self) -> Result<String, String> {
        let mut hasher = Sha256::new();
        serde_json::to_writer(&mut hasher, &self.files).map_err(|_| "备份摘要失败")?;
        Ok(format!("{:x}", hasher.finalize()))
    }
    pub fn pack(
        self,
        pass: &str,
        mut upload: impl FnMut(&str, &[u8]) -> Result<u64, String>,
    ) -> Result<Vec<u8>, String> {
        let salt = rand::random::<[u8; 16]>();
        let crypto = cipher(pass, &salt)?;
        let id = random_id();
        let mut parts = Vec::new();
        let mut buffer = Vec::with_capacity(VOLUME);
        let mut flush = |bytes: &mut Vec<u8>| -> Result<(), String> {
            let name = format!("{id}-{}", parts.len());
            let body = seal(&crypto, &compress(bytes)?, &name)?;
            parts.push(upload(&name, &body)?);
            bytes.clear();
            Ok(())
        };
        for (file, (root, path)) in self.files.iter().zip(self.paths) {
            if file.directory {
                continue;
            }
            let mut reader = input(file.kind, &root, &path)?;
            let mut hash = Sha256::new();
            let mut left = file.size;
            while left > 0 {
                let n = usize::try_from(left)
                    .unwrap_or(usize::MAX)
                    .min(VOLUME - buffer.len());
                let start = buffer.len();
                buffer.resize(start + n, 0);
                reader
                    .read_exact(&mut buffer[start..])
                    .map_err(|_| "文件在备份期间已更改")?;
                hash.update(&buffer[start..]);
                left -= n as u64;
                if buffer.len() == VOLUME {
                    flush(&mut buffer)?;
                }
            }
            if reader.read(&mut [0]).map_err(|_| "读取备份文件失败")? != 0
                || format!("{:x}", hash.finalize()) != file.sha256
            {
                return Err("文件在备份期间已更改，请重试".into());
            }
        }
        if !buffer.is_empty() {
            flush(&mut buffer)?;
        }
        Index {
            id,
            files: self.files,
            parts,
            layout: None,
        }
        .encode(&crypto, salt)
    }
}

impl Index {
    fn encode(&self, crypto: &aes_gcm::Aes256Gcm, salt: [u8; 16]) -> Result<Vec<u8>, String> {
        let manifest = serde_json::to_vec(self).map_err(|_| "无法创建备份清单")?;
        if manifest.len() > MAX_INDEX {
            return Err("备份清单过大".into());
        }
        let mut blob = MAGIC.to_vec();
        blob.extend(salt);
        blob.extend(seal(crypto, &compress(&manifest)?, "index")?);
        if blob.len() > MAX_CONFIG_BACKUP {
            return Err("压缩备份清单过大".into());
        }
        Ok(blob)
    }
}

#[cfg(test)]
mod tests {
    use super::{Preview, Snapshot, Sources};
    use std::fs;

    #[test]
    fn builtins_are_recovered_separately_and_restored_files_are_private() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("app");
        let bundled = tmp.path().join("builtins");
        fs::create_dir_all(&bundled).unwrap();
        fs::write(bundled.join("language.wasm"), b"fixture").unwrap();
        let mut sources = Sources::new(app.clone(), app.join("extensions"), vec![]);
        sources.bundled.push(bundled);
        let mut data = vec![];
        let blob = Snapshot::collect(&sources, false, true)
            .unwrap()
            .pack("fixture-key", |_, b| {
                data = b.to_vec();
                Ok(1)
            })
            .unwrap();
        let recovered = app.join("backup/recovered/example");
        sources.folders.push(recovered.clone());
        Preview::open(&blob, "fixture-key", &sources)
            .unwrap()
            .confirm(|_, _| Ok(data.clone()))
            .unwrap();
        assert!(!sources.extensions.exists());
        let path = recovered.join("builtin-0/language.wasm");
        assert_eq!(fs::read(&path).unwrap(), b"fixture");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o077, 0);
        }
    }
}
