//! A local, password-protected catalog owns only the objects created by this
//! installation. Cloud indexes are self-contained and never depend on this cache.
use super::{
    checked, compress, decompress, input, open, random_id, seal, Entry, Index, Snapshot, MAX_INDEX,
    VOLUME,
};
use crate::backup::{
    runtime::{atomic_bytes, now, UploadTarget},
    snapshot::cipher_with_id,
    valid_name,
};
use aes_gcm::Aes256Gcm;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{Read, SeekFrom},
    path::{Path, PathBuf},
};

pub(super) const BLOCK: usize = 4 * 1024 * 1024;

fn block_length(remaining: u64) -> usize {
    usize::try_from(remaining).unwrap_or(usize::MAX).min(BLOCK)
}

pub(super) fn hash_blocks(mut input: impl Read) -> Result<(u64, String, Vec<String>), String> {
    let mut hash = Sha256::new();
    let mut blocks = vec![];
    let mut buffer = Vec::with_capacity(BLOCK);
    let mut size = 0;
    loop {
        buffer.clear();
        let n = input
            .by_ref()
            .take(BLOCK as u64)
            .read_to_end(&mut buffer)
            .map_err(|_| "读取备份文件失败")?;
        if n == 0 {
            break;
        }
        hash.update(&buffer);
        blocks.push(format!("{:x}", Sha256::digest(&buffer)));
        size += n as u64;
    }
    Ok((size, format!("{:x}", hash.finalize()), blocks))
}

// File order is implicit. Every non-empty file uses ceil(size / BLOCK) slices.
// Each tuple is a volume index and an offset in the decompressed volume.
#[derive(Serialize, Deserialize, Default)]
pub(super) struct Layout {
    pub names: Vec<String>,
    pub slices: Vec<(usize, usize)>,
}

impl Layout {
    pub(super) fn validate(&self, files: &[Entry], parts: usize) -> Result<(), String> {
        let mut slices = self.slices.iter();
        if parts != self.names.len() || self.names.iter().any(|n| !valid_name("objects", n)) {
            return Err("无效的增量备份分卷".into());
        }
        for file in files {
            let mut remaining = file.size;
            while remaining > 0 {
                let &(part, offset) = slices.next().ok_or("缺少增量备份数据块")?;
                let len = block_length(remaining);
                if part >= parts || offset > VOLUME - len {
                    return Err("增量备份数据块超出范围".into());
                }
                remaining -= len as u64;
            }
        }
        if slices.next().is_some() {
            return Err("增量备份清单长度异常".into());
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize, Default)]
struct Catalog {
    versions: Vec<Version>,
    objects: BTreeMap<String, Volume>,
}
#[derive(Serialize, Deserialize)]
struct Version {
    name: String,
    id: u64,
    size: u64,
    volumes: Vec<String>,
}
#[derive(Serialize, Deserialize, Default)]
struct Volume {
    id: u64,
    size: u64,
    blocks: Vec<(String, usize)>,
}

type Inventory = BTreeMap<String, (u64, u64)>;
fn matches_remote(remote: &Inventory, name: &str, id: u64, size: u64) -> bool {
    remote
        .get(name)
        .is_some_and(|&(remote_id, bytes)| (remote_id == 0 || remote_id == id) && size == bytes)
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::backup) struct Stats {
    uploaded_volumes: usize,
    reused_bytes: u64,
    removed_versions: usize,
    removed_volumes: usize,
    pub cleanup_pending: bool,
}

impl Stats {
    pub(in crate::backup) fn pending() -> Self {
        Self {
            cleanup_pending: true,
            ..Self::default()
        }
    }
    pub(in crate::backup) fn append_to(&self, response: &mut serde_json::Value) {
        if let (Some(fields), serde_json::Value::Object(stats)) =
            (response.as_object_mut(), serde_json::json!(self))
        {
            fields.extend(stats);
        }
    }
}

// The source path is never serialized. Only new blocks need a second read.
struct Source {
    file: usize,
    offset: u64,
    len: usize,
    hash: String,
}
struct Plan {
    id: String,
    layout: Layout,
    uploads: Vec<(String, Vec<Source>)>,
    reused: u64,
}

impl Plan {
    fn new(snapshot: &Snapshot, catalog: &Catalog, remote: &Inventory) -> Self {
        let mut known = HashMap::new();
        for (name, volume) in &catalog.objects {
            if volume.id == 0 || !matches_remote(remote, name, volume.id, volume.size) {
                continue;
            }
            let mut offset = 0;
            for (hash, len) in &volume.blocks {
                known.insert(hash.as_str(), (name.clone(), offset));
                offset += len;
            }
        }

        let id = random_id();
        let mut uploads: Vec<(String, Vec<Source>)> = vec![];
        let mut layout = Layout::default();
        let mut indices = HashMap::new();
        let mut used = VOLUME;
        let mut reused = 0;
        for (file, entry) in snapshot.files.iter().enumerate() {
            if entry.size == 0 {
                continue;
            }
            let hashes = snapshot
                .blocks
                .get(&file)
                .map_or_else(|| std::slice::from_ref(&entry.sha256), Vec::as_slice);
            for (block, hash) in hashes.iter().enumerate() {
                let offset = block as u64 * BLOCK as u64;
                let len = block_length(entry.size - offset);
                let (name, start) = if let Some(location) = known.get(hash.as_str()) {
                    reused += len as u64;
                    location.clone()
                } else {
                    if used + len > VOLUME {
                        uploads.push((format!("{id}-{}", uploads.len()), vec![]));
                        used = 0;
                    }
                    let (name, sources) = uploads.last_mut().expect("nonempty volume");
                    sources.push(Source {
                        file,
                        offset,
                        len,
                        hash: hash.clone(),
                    });
                    let location = (name.clone(), used);
                    known.insert(hash, location.clone());
                    used += len;
                    location
                };
                let index = *indices.entry(name.clone()).or_insert_with(|| {
                    layout.names.push(name);
                    layout.names.len() - 1
                });
                layout.slices.push((index, start));
            }
        }
        Self {
            id,
            layout,
            uploads,
            reused,
        }
    }
}

struct Store {
    path: PathBuf,
    salt: [u8; 16],
    crypto: Aes256Gcm,
    catalog: Catalog,
}

impl Store {
    fn load(root: &Path, destination: &str, pass: &str) -> Result<Self, String> {
        let scope = format!("{:x}", Sha256::digest(destination.as_bytes()));
        let salt_path = checked(root, &format!("backup/incremental/{scope}.salt"))?;
        let salt: [u8; 16] = match fs::read(&salt_path) {
            Ok(data) => data.try_into().map_err(|_| "增量备份盐值无效")?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let salt = rand::random::<[u8; 16]>();
                atomic_bytes(&salt_path, &salt)?;
                salt
            }
            Err(_) => return Err("无法读取增量备份信息".into()),
        };
        // A password change starts an independent catalog. Random GCM nonces
        // and distinct authenticated labels bind every ciphertext to its role.
        let (crypto, key_id) = cipher_with_id(pass, &salt)?;
        let path = checked(root, &format!("backup/incremental/{scope}-{key_id}.enc"))?;
        let catalog = match fs::File::open(&path) {
            Ok(file) => {
                let mut data = vec![];
                file.take(MAX_INDEX as u64 + 1)
                    .read_to_end(&mut data)
                    .map_err(|_| "无法读取增量备份索引")?;
                let raw = open(&crypto, &data, "local-catalog")?;
                serde_json::from_slice(&decompress(&raw, MAX_INDEX)?)
                    .map_err(|_| "增量备份索引无效")?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Catalog::default(),
            Err(_) => return Err("无法访问增量备份索引".into()),
        };
        Ok(Self {
            path,
            salt,
            crypto,
            catalog,
        })
    }

    fn save(&self) -> Result<(), String> {
        let plain = serde_json::to_vec(&self.catalog).map_err(|_| "无法创建增量备份索引")?;
        if plain.len() > MAX_INDEX {
            return Err("增量备份索引过大".into());
        }
        let bytes = seal(&self.crypto, &compress(&plain)?, "local-catalog")?;
        if bytes.len() > MAX_INDEX {
            return Err("增量备份索引过大".into());
        }
        atomic_bytes(&self.path, &bytes)
    }

    fn upload(
        &mut self,
        target: &mut UploadTarget<'_>,
        snapshot: Snapshot,
        stats: &mut Stats,
    ) -> Result<(), String> {
        let remote = if self.catalog.objects.is_empty() {
            Inventory::new()
        } else {
            target.inventory("objects")?
        };
        let plan = Plan::new(&snapshot, &self.catalog, &remote);
        stats.reused_bytes = plan.reused;
        // Record exact names before writing any volume. A failed job (including
        // a crash between PUT and its reply) cannot leave undiscoverable parts.
        for (name, _) in &plan.uploads {
            self.catalog.objects.insert(name.clone(), Volume::default());
        }
        if !plan.uploads.is_empty() {
            self.save()?;
        }
        let mut bytes = Vec::new();
        for (name, sources) in plan.uploads {
            bytes.clear();
            let mut volume = Volume::default();
            for source in sources {
                let (root, path) = &snapshot.paths[source.file];
                let file = &snapshot.files[source.file];
                let mut reader = input(file.kind, root, path)?;
                if reader.seek(SeekFrom::End(0)).ok() != Some(file.size) {
                    return Err("文件在备份期间已更改，请重试".into());
                }
                let start = bytes.len();
                bytes.resize(start + source.len, 0);
                reader
                    .seek(SeekFrom::Start(source.offset))
                    .and_then(|_| reader.read_exact(&mut bytes[start..]))
                    .map_err(|_| "文件在备份期间已更改")?;
                if format!("{:x}", Sha256::digest(&bytes[start..])) != source.hash {
                    return Err("文件在备份期间已更改，请重试".into());
                }
                volume.blocks.push((source.hash, source.len));
            }
            let body = seal(&self.crypto, &compress(&bytes)?, &name)?;
            volume.id = target.put("objects", &name, &body)?;
            volume.size = body.len() as u64;
            self.catalog.objects.insert(name, volume);
            stats.uploaded_volumes += 1;
        }
        let volumes = plan.layout.names.clone();
        let parts = volumes
            .iter()
            .map(|name| self.catalog.objects[name].id)
            .collect();
        let index = Index {
            id: plan.id,
            files: snapshot.files,
            parts,
            layout: Some(plan.layout),
        };
        let body = index.encode(&self.crypto, self.salt)?;
        let name = format!("cfg-{}-{}", now(), random_id());
        // A zero ID is a prepared publication. If the response is lost, check
        // the listing on recovery before deciding whether this version exists.
        self.catalog.versions.push(Version {
            name: name.clone(),
            id: 0,
            size: body.len() as u64,
            volumes,
        });
        self.save()?;
        let id = target.put("config", &name, &body)?;
        self.catalog.versions.last_mut().unwrap().id = id;
        self.save()
    }

    fn cleanup(
        &mut self,
        target: &mut UploadTarget<'_>,
        keep: usize,
        stats: &mut Stats,
    ) -> Result<(), String> {
        let catalog = &mut self.catalog;
        let all_refs: HashSet<_> = catalog.versions.iter().flat_map(|v| &v.volumes).collect();
        if (keep == 0 || catalog.versions.len() <= keep)
            && catalog.versions.iter().all(|v| v.id != 0)
            && all_refs.len() == catalog.objects.len()
        {
            return Ok(());
        }

        let configs = target.inventory("config")?;
        let objects = target.inventory("objects")?;
        for v in &mut catalog.versions {
            if v.id == 0 {
                if let Some(&(id, size)) = configs.get(&v.name) {
                    if size != v.size {
                        return Err("云端备份清单大小异常".into());
                    }
                    v.id = id.max(1);
                }
            }
        }
        let valid = catalog.versions.iter().filter(|v| v.id > 0).count();
        let expired = if keep == 0 {
            0
        } else {
            valid.saturating_sub(keep)
        };
        let mut live = HashSet::new();
        for v in catalog.versions.iter().filter(|v| v.id > 0).skip(expired) {
            if !matches_remote(&configs, &v.name, v.id, v.size) {
                return Err("未确认保留清单，暂停清理".into());
            }
            for name in &v.volumes {
                let volume = catalog.objects.get(name).ok_or("缺少分卷记录")?;
                if !matches_remote(&objects, name, volume.id, volume.size) {
                    return Err("未确认保留分卷，暂停清理".into());
                }
                live.insert(name.clone());
            }
        }
        if valid == 0 {
            return Err("尚无已确认的备份".into());
        }

        // Do not infer ownership or liveness from a (possibly truncated) listing.
        // Even a missing index must have an explicit DELETE/404 before unpinning.
        let mut to_remove = expired;
        for version in &mut catalog.versions {
            if version.id == 0 || to_remove > 0 {
                if configs.contains_key(&version.name)
                    && !matches_remote(&configs, &version.name, version.id, version.size)
                {
                    return Err("云端清单已变化，暂停清理".into());
                }
                target.delete("config", &version.name)?;
                if version.id != 0 {
                    to_remove -= 1;
                    stats.removed_versions += 1;
                }
                version.id = 0;
            }
        }
        catalog.versions.retain(|v| v.id != 0);
        // Checkpoint deleted indexes before touching data. Retrying a partial
        // sweep only sees unreferenced volumes, even if the user changes keep.
        self.save()?;
        let obsolete: Vec<_> = self
            .catalog
            .objects
            .keys()
            .filter(|n| !live.contains(*n))
            .cloned()
            .collect();
        for name in obsolete {
            let v = &self.catalog.objects[&name];
            if v.id != 0
                && objects.contains_key(&name)
                && !matches_remote(&objects, &name, v.id, v.size)
            {
                return Err("云端分卷已变化，暂停清理".into());
            }
            target.delete("objects", &name)?;
            self.catalog.objects.remove(&name);
            stats.removed_volumes += 1;
        }
        self.save()
    }
}

pub(in crate::backup) fn run(
    root: &Path,
    destination: &str,
    pass: &str,
    target: &mut UploadTarget<'_>,
    snapshot: Option<Snapshot>,
    keep: u32,
) -> Result<Stats, String> {
    let mut store = Store::load(root, destination, pass)?;
    let mut stats = Stats::default();
    if let Some(snapshot) = snapshot {
        store.upload(target, snapshot, &mut stats)?;
    }
    if store.cleanup(target, keep as usize, &mut stats).is_err() {
        log::warn!("[Backup] phase=cleanup state=pending");
        stats.cleanup_pending = true;
    }
    Ok(stats)
}
