use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::Result;

use super::merkle::{self, MerkleNode};
use super::watcher::{FileWatcher, IndexEvent};
use crate::chunker::{self, Chunk};
use crate::search::bm25::Bm25Index;

#[derive(Debug, Default)]
pub struct IndexStats {
    pub files_indexed: usize,
    pub chunks_indexed: usize,
    pub files_updated: usize,
    pub files_removed: usize,
    pub files_hashed: usize,
    pub elapsed_ms: u64,
}

pub struct IncrementalIndexer {
    bm25: Bm25Index,
    merkle_tree: Option<MerkleNode>,
    hash_cache: merkle::HashCache,
    last_full_verification: Instant,
    workspace_root: PathBuf,
    watcher: Option<FileWatcher>,
    total_file_count: usize,
}

impl IncrementalIndexer {
    pub fn new(workspace_root: &Path) -> Self {
        Self {
            bm25: Bm25Index::new(),
            merkle_tree: None,
            hash_cache: merkle::HashCache::default(),
            last_full_verification: Instant::now(),
            workspace_root: workspace_root.to_path_buf(),
            watcher: None,
            total_file_count: 0,
        }
    }

    pub fn full_index(&mut self) -> Result<IndexStats> {
        // Stop parsing at the existing limit to bound startup memory on large projects.
        const MAX_TOTAL_CHUNKS: usize = 50_000;
        let start = Instant::now();
        let chunks = chunker::ast_chunker::chunk_directory_limited(
            &self.workspace_root,
            &self.workspace_root,
            MAX_TOTAL_CHUNKS,
        );

        let mut files = std::collections::HashSet::new();
        for c in &chunks {
            files.insert(c.file_path.as_str());
        }
        self.total_file_count = files.len();

        let chunk_count = chunks.len();
        self.bm25 = Bm25Index::build(chunks);
        self.hash_cache = merkle::HashCache::default();
        let (tree, files_hashed) = merkle::build_cached_tree(&self.workspace_root, &mut self.hash_cache, &Default::default())?;
        self.merkle_tree = Some(tree);
        self.last_full_verification = Instant::now();

        Ok(IndexStats {
            files_indexed: self.total_file_count,
            chunks_indexed: chunk_count,
            files_updated: 0,
            files_removed: 0,
            files_hashed,
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }

    /// Start the file watcher for live re-indexing. No-op if already started.
    pub fn start_watching(&mut self) -> Result<()> {
        if self.watcher.is_some() {
            return Ok(());
        }
        self.watcher = Some(FileWatcher::new(&self.workspace_root)?);
        Ok(())
    }

    pub fn stop_watching(&mut self) {
        self.watcher = None;
    }

    pub fn is_watching(&self) -> bool {
        self.watcher.is_some()
    }

    pub fn is_indexed(&self) -> bool {
        self.bm25.chunk_count() > 0
    }

    /// Process any pending file-system events and incrementally update the index.
    pub fn update(&mut self) -> Result<IndexStats> {
        let start = Instant::now();
        let mut stats = IndexStats::default();

        // Watcher notifications bypass the metadata cache. Periodic full
        // verification catches missed events and same-metadata edits.
        let changed = self.watcher.as_ref().map(|watcher| watcher.poll_changes().into_iter().map(|event| match event {
            IndexEvent::FileChanged(path) | IndexEvent::FileCreated(path) | IndexEvent::FileDeleted(path) => PathBuf::from(path),
        }).collect()).unwrap_or_default();
        if self.last_full_verification.elapsed() >= Duration::from_secs(30 * 60) {
            self.hash_cache = merkle::HashCache::default();
            self.last_full_verification = Instant::now();
        }
        let (next, files_hashed) = merkle::build_cached_tree(&self.workspace_root, &mut self.hash_cache, &changed)?;
        stats.files_hashed = files_hashed;
        let old = self.merkle_tree.as_ref().map(merkle::flatten).unwrap_or_default();
        let new = merkle::flatten(&next);
        let changed_files: Vec<_> = new.iter().filter(|(p, hash)| old.get(*p) != Some(*hash)).map(|(p, _)| p.to_string_lossy().replace('\\', "/")).collect();
        let deleted_files: Vec<_> = old.keys().filter(|p| !new.contains_key(*p)).map(|p| p.to_string_lossy().replace('\\', "/")).collect();

        for path in &deleted_files {
            self.bm25.remove_file(path);
            stats.files_removed += 1;
        }

        for rel_path in &changed_files {
            let abs_path = self.workspace_root.join(rel_path);
            if !abs_path.is_file() {
                continue;
            }

            self.bm25.remove_file(rel_path);

            match chunker::chunk_file(&abs_path, &self.workspace_root) {
                Ok(new_chunks) => {
                    if !new_chunks.is_empty() {
                        self.bm25.add_chunks(new_chunks);
                    }
                    stats.files_updated += 1;
                }
                Err(_) => {
                    // File couldn't be chunked (binary, unsupported, etc.) — skip
                }
            }
        }

        self.merkle_tree = Some(next);
        self.total_file_count = self.bm25.chunks().iter().map(|c| c.file_path.as_str()).collect::<std::collections::HashSet<_>>().len();
        stats.files_indexed = self.total_file_count;

        stats.chunks_indexed = self.bm25.chunk_count();
        stats.elapsed_ms = start.elapsed().as_millis() as u64;
        Ok(stats)
    }

    pub fn search(&self, query: &str, limit: usize) -> Vec<(&Chunk, f64)> {
        self.bm25.search(query, limit)
    }

    pub fn chunks(&self) -> &[Chunk] {
        self.bm25.chunks()
    }

    pub fn chunk_count(&self) -> usize {
        self.bm25.chunk_count()
    }

    pub fn file_count(&self) -> usize {
        self.total_file_count
    }

    pub fn workspace_root(&self) -> &Path {
        &self.workspace_root
    }
}
