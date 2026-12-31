use super::{
    checked, cipher, config_path, decompress, hash, json_config, open, path_id, sanitize, Entry,
    Index, Kind, Sources, MAGIC, MAX_CONFIG_BACKUP, MAX_ENTRIES, MAX_INDEX, VOLUME,
};
use aes_gcm::Aes256Gcm;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fmt::Write as _,
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

// Read both the original sequential stream and the new block map. Keep one
// decoded volume in memory. Only cache ciphertext for non-adjacent revisits.
#[derive(Default)]
struct Volumes {
    current: Option<usize>,
    plain: Vec<u8>,
    position: u64,
    slice: usize,
    revisit: HashSet<usize>,
    cache: Option<tempfile::TempDir>,
}

impl Volumes {
    fn new(index: &Index) -> Self {
        let mut reader = Self::default();
        if let Some(layout) = &index.layout {
            let mut seen = HashSet::new();
            let mut previous = None;
            for &(part, _) in &layout.slices {
                if previous != Some(part) && !seen.insert(part) {
                    reader.revisit.insert(part);
                }
                previous = Some(part);
            }
        }
        reader
    }

    fn next(
        &mut self,
        preview: &Preview,
        remaining: u64,
        download: &mut impl FnMut(&str, u64) -> Result<Vec<u8>, String>,
    ) -> Result<&[u8], String> {
        let index = &preview.index;
        let (part, start, limit) = if let Some(layout) = &index.layout {
            let &(part, offset) = layout.slices.get(self.slice).ok_or("缺少增量备份数据块")?;
            self.slice += 1;
            (part, offset, super::incremental::BLOCK)
        } else {
            let part =
                usize::try_from(self.position / VOLUME as u64).map_err(|_| "分卷位置无效")?;
            let offset =
                usize::try_from(self.position % VOLUME as u64).map_err(|_| "分卷位置无效")?;
            (part, offset, VOLUME - offset)
        };
        if self.current != Some(part) {
            let name = match &index.layout {
                Some(layout) => layout.names[part].clone(),
                None => format!("{}-{part}", index.id),
            };
            let id = *index.parts.get(part).ok_or("缺少分卷")?;
            let sealed = if self.revisit.contains(&part) {
                if self.cache.is_none() {
                    self.cache = Some(tempfile::tempdir().map_err(|_| "无法创建分卷缓存")?);
                }
                let path = self.cache.as_ref().unwrap().path().join(part.to_string());
                if path.exists() {
                    fs::read(path).map_err(|_| "无法读取分卷缓存")?
                } else {
                    let bytes = download(&name, id)?;
                    fs::write(path, &bytes).map_err(|_| "无法暂存加密分卷")?;
                    bytes
                }
            } else {
                download(&name, id)?
            };
            self.plain = decompress(&open(&preview.crypto, &sealed, &name)?, VOLUME)?;
            self.current = Some(part);
        }
        let n = usize::try_from(remaining).unwrap_or(usize::MAX).min(limit);
        self.position += n as u64;
        self.plain
            .get(start..start + n)
            .ok_or_else(|| "分卷长度异常".into())
    }
}

pub struct Preview {
    index: Index,
    crypto: Aes256Gcm,
    targets: Sources,
    base: Vec<Option<String>>,
    created: Instant,
}

fn merge(local: &mut Value, incoming: Value) {
    if let (Some(a), Some(b)) = (local.as_object_mut(), incoming.as_object()) {
        for (key, val) in b {
            merge(a.entry(key).or_insert(Value::Null), val.clone());
        }
    } else {
        *local = incoming;
    }
}

impl Preview {
    pub fn open(blob: &[u8], pass: &str, targets: &Sources) -> Result<Self, String> {
        if !blob.starts_with(MAGIC) || !(52..=MAX_CONFIG_BACKUP).contains(&blob.len()) {
            return Err("无效的全量备份".into());
        }
        let crypto = cipher(pass, &blob[8..24])?;
        let raw = open(&crypto, &blob[24..], "index")?;
        let index: Index =
            serde_json::from_slice(&decompress(&raw, MAX_INDEX)?).map_err(|_| "无效的备份清单")?;
        if index.id.len() != 32
            || !index.id.bytes().all(|b| b.is_ascii_hexdigit())
            || index.files.len() > MAX_ENTRIES
            || index.parts.contains(&0)
        {
            return Err("无效的备份索引".into());
        }
        let mut preview = Self {
            index,
            crypto,
            targets: targets.clone(),
            base: vec![],
            created: Instant::now(),
        };
        let mut unique = HashSet::new();
        let mut total = 0u64;
        for f in &preview.index.files {
            let dest = preview.destination(f)?;
            if !unique.insert(dest)
                || (f.directory && (f.size != 0 || !f.sha256.is_empty()))
                || (!f.directory
                    && (f.sha256.len() != 64 || !f.sha256.bytes().all(|b| b.is_ascii_hexdigit())))
            {
                return Err("备份包含重复或无效的文件项".into());
            }
            total = total.checked_add(f.size).ok_or("备份大小无效")?;
        }
        if let Some(layout) = &preview.index.layout {
            layout.validate(&preview.index.files, preview.index.parts.len())?;
        } else if total.div_ceil(VOLUME as u64) != preview.index.parts.len() as u64 {
            return Err("备份分卷不完整".into());
        }
        preview.base = preview.fingerprint()?;
        Ok(preview)
    }
    fn root(&self, f: &Entry) -> Result<&Path, String> {
        match f.kind {
            Kind::Settings if config_path(&f.path, f.directory) => Ok(&self.targets.root),
            Kind::Extensions => Ok(&self.targets.extensions),
            Kind::Bundled | Kind::Folders => self
                .targets
                .folders
                .first()
                .map(PathBuf::as_path)
                .ok_or_else(|| "未指定恢复目录".into()),
            Kind::Settings => Err("配置文件路径不允许恢复".into()),
        }
    }
    fn destination(&self, f: &Entry) -> Result<PathBuf, String> {
        let dest = checked(self.root(f)?, &f.path)?;
        if self.targets.excluded.contains(&path_id(&dest)) {
            return Err("恢复路径指向登录文件".into());
        }
        Ok(dest)
    }
    fn fingerprint(&self) -> Result<Vec<Option<String>>, String> {
        if let Some(parent) = self
            .targets
            .folders
            .first()
            .and_then(|p| p.strip_prefix(&self.targets.root).ok())
        {
            checked(
                &self.targets.root,
                &parent.to_string_lossy().replace('\\', "/"),
            )?;
        }
        self.index
            .files
            .iter()
            .map(|f| {
                let path = self.destination(f)?;
                if !path.try_exists().map_err(|_| "无法检查恢复目录")? {
                    return Ok(None);
                }
                if f.directory && path.is_dir() {
                    return Ok(Some(String::new()));
                }
                if f.directory || !path.is_file() {
                    return Err("恢复位置存在同名文件或目录冲突".into());
                }
                hash(fs::File::open(path).map_err(|_| "无法读取本机文件")?).map(|(_, h)| Some(h))
            })
            .collect()
    }
    pub(crate) fn summary(&self) -> String {
        let mut counts = [0usize; 4];
        for f in &self.index.files {
            if !f.directory {
                counts[f.kind as usize] += 1;
            }
        }
        let mut summary = format!(
            "将恢复 {} 个配置文件、{} 个用户扩展文件、{} 个内置扩展文件、{} 个指定目录文件。",
            counts[0], counts[1], counts[2], counts[3]
        );
        if self
            .index
            .files
            .iter()
            .any(|f| matches!(f.kind, Kind::Folders | Kind::Bundled))
        {
            let _ = write!(
                summary,
                "内置扩展和指定目录文件另存到 {}。",
                self.targets.folders[0].display()
            );
        }
        summary.push_str("同名配置和用户扩展可能被覆盖。扩展、任务和钩子可能执行代码，仅恢复可信备份。完成后请重启 SideX。");
        summary
    }

    pub fn confirm(
        self,
        mut download: impl FnMut(&str, u64) -> Result<Vec<u8>, String>,
    ) -> Result<(), String> {
        if self.created.elapsed() > Duration::from_secs(300) || self.base != self.fingerprint()? {
            return Err("预览已过期或本地文件已改变，请重新预览".into());
        }
        let mut stages = BTreeMap::new();
        let mut pending = vec![];
        let mut volumes = Volumes::new(&self.index);
        for (i, f) in self.index.files.iter().enumerate() {
            let root = self.root(f)?;
            if !stages.contains_key(root) {
                fs::create_dir_all(root).map_err(|_| "无法创建恢复目录")?;
                let stage = tempfile::Builder::new()
                    .prefix(".sidex-restore-")
                    .tempdir_in(root)
                    .map_err(|_| "无法创建暂存目录")?;
                stages.insert(root.to_owned(), stage);
            }
            let stage = stages[root].path();
            let dest = self.destination(f)?;
            let source = stage.join(format!("new-{i}"));
            if !f.directory {
                let mut options = fs::OpenOptions::new();
                options.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                let mut out = options.open(&source).map_err(|_| "无法暂存备份")?;
                let mut h = Sha256::new();
                let mut left = f.size;
                while left > 0 {
                    let piece = volumes.next(&self, left, &mut download)?;
                    h.update(piece);
                    out.write_all(piece)
                        .map_err(|_| "暂存失败，请检查磁盘空间")?;
                    left -= piece.len() as u64;
                }
                if format!("{:x}", h.finalize()) != f.sha256 {
                    return Err("恢复文件校验失败".into());
                }
                out.sync_all().map_err(|_| "写入暂存文件失败")?;
                drop(out);
                if json_config(f.kind, &f.path) {
                    let mut value = super::super::runtime::read_json(&source)?;
                    sanitize(&mut value);
                    if dest.exists() && value.is_object() {
                        let mut local = super::super::runtime::read_json(&dest)?;
                        merge(&mut local, value);
                        value = local;
                    }
                    fs::write(
                        &source,
                        serde_json::to_vec_pretty(&value).map_err(|_| "配置合并失败")?,
                    )
                    .map_err(|_| "无法写入合并配置")?;
                }
                #[cfg(unix)]
                if f.executable && f.kind != Kind::Settings {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&source, fs::Permissions::from_mode(0o700))
                        .map_err(|_| "无法恢复文件权限")?;
                }
            }
            pending.push((source, stage.join(format!("old-{i}"))));
        }
        let sequential_size = self.index.parts.len().saturating_sub(1) as u64 * VOLUME as u64
            + volumes.plain.len() as u64;
        if (self.index.layout.is_none() && volumes.position != sequential_size)
            || self.fingerprint()? != self.base
        {
            return Err("恢复期间文件已改变或分卷长度异常".into());
        }
        self.commit(pending, stages)
    }

    fn commit(
        &self,
        pending: Vec<(PathBuf, PathBuf)>,
        stages: BTreeMap<PathBuf, tempfile::TempDir>,
    ) -> Result<(), String> {
        let mut applied = vec![];
        let commit = (|| -> Result<(), String> {
            for (f, (source, old)) in self.index.files.iter().zip(pending) {
                let dest = self.destination(f)?;
                if f.directory {
                    fs::create_dir_all(dest).map_err(|_| "无法恢复目录")?;
                    continue;
                }
                fs::create_dir_all(dest.parent().ok_or("无效路径")?)
                    .map_err(|_| "无法创建恢复目录")?;
                let previous = if dest.exists() {
                    fs::rename(&dest, &old).map_err(|_| "无法替换本地文件")?;
                    Some(old)
                } else {
                    None
                };
                applied.push((dest.clone(), previous));
                fs::rename(source, dest).map_err(|_| "无法提交恢复文件")?;
            }
            Ok(())
        })();
        if let Err(err) = commit {
            let mut failed = false;
            for (dest, old) in applied.into_iter().rev() {
                if dest.exists() && fs::remove_file(&dest).is_err() {
                    failed = true;
                }
                if let Some(old) = old {
                    if fs::rename(old, dest).is_err() {
                        failed = true;
                    }
                }
            }
            if failed {
                for dir in stages.into_values() {
                    let _ = dir.keep();
                }
                return Err("无法完整回滚，原始文件已保留在 .sidex-restore- 暂存目录中".into());
            }
            return Err(err);
        }
        Ok(())
    }
}
