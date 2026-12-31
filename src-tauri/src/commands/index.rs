//! High-performance in-memory text indexing for code search
//!
//! This module provides fast text search capabilities using:
//! - Inverted index (word -> locations)
//! - Trigram indexing for fuzzy/substring search
//! - Incremental updates for file changes
//! - Multi-threaded indexing with Rayon

use super::settings::SettingsStore;
use dashmap::DashMap;
use rayon::prelude::*;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use tauri::State;

const DEFAULT_MAX_FILE_SIZE: u64 = 1024 * 1024; // 1MB
const DEFAULT_MAX_RESULTS: usize = 1000;
#[allow(dead_code)]
const BINARY_CHECK_BYTES: usize = 8192; // 8KB

/// Options for building the index
#[derive(Debug, Clone, Deserialize)]
pub struct IndexOptions {
    pub file_extensions: Vec<String>,
    pub max_file_size: Option<u64>,
    pub exclude_dirs: Option<Vec<String>>,
}

impl Default for IndexOptions {
    fn default() -> Self {
        Self {
            file_extensions: vec![],
            max_file_size: Some(DEFAULT_MAX_FILE_SIZE),
            exclude_dirs: Some(vec![
                "node_modules".to_string(),
                ".git".to_string(),
                "target".to_string(),
                "dist".to_string(),
                "build".to_string(),
                "out".to_string(),
                ".gradle".to_string(),
                ".kotlin".to_string(),
                ".cxx".to_string(),
                ".externalNativeBuild".to_string(),
                ".repo".to_string(),
                "__pycache__".to_string(),
                ".next".to_string(),
            ]),
        }
    }
}

/// Options for searching the index
#[derive(Debug, Clone, Deserialize)]
pub struct SearchOptions {
    pub case_sensitive: bool,
    pub max_results: Option<usize>,
    pub whole_word: bool,
    pub regex: bool,
    pub file_pattern: Option<String>,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            case_sensitive: false,
            max_results: Some(DEFAULT_MAX_RESULTS),
            whole_word: false,
            regex: false,
            file_pattern: None,
        }
    }
}

/// Search result containing location and context
#[derive(Debug, Clone, Serialize)]
pub struct SearchResult {
    pub path: String,
    pub line_number: usize,
    pub column: usize,
    pub line_content: String,
    pub score: f32,
}

/// File change event for incremental updates
#[derive(Debug, Clone, Deserialize)]
pub struct FileChange {
    pub path: String,
    pub change_type: String, // "created", "modified", "deleted"
}

/// Statistics about the index
#[derive(Debug, Clone, Serialize)]
pub struct IndexStats {
    pub total_files: usize,
    pub total_words: usize,
    pub memory_bytes: usize,
    pub root_path: String,
}

/// Location of a word occurrence in a file
#[derive(Debug, Clone)]
struct WordLocation {
    file_id: u32,
    line: usize,
    column: usize,
}

/// Information stored about each indexed file
#[derive(Debug, Clone)]
struct FileInfo {
    path: String,
    words: HashSet<String>, // Words present in this file (for removal)
    fingerprint: u64,
}

/// Inverted index for fast text search
pub struct InvertedIndex {
    /// word -> list of (`file_id`, line, column)
    word_index: DashMap<String, Vec<WordLocation>>,
    /// trigram -> list of words containing it (for fuzzy search)
    trigram_index: Option<DashMap<String, Vec<String>>>,
    /// `file_id` -> file path mapping
    files: DashMap<u32, FileInfo>,
    /// path -> `file_id` reverse mapping
    path_to_id: DashMap<String, u32>,
    /// Next available file ID
    next_file_id: AtomicU32,
    /// Root path of the indexed directory
    root_path: std::sync::RwLock<String>,
    /// Word tokenizer regex
    word_regex: Regex,
    /// Total memory estimate (in bytes)
    memory_estimate: AtomicUsize,
}

impl InvertedIndex {
    fn new(enable_trigram: bool) -> Self {
        Self {
            word_index: DashMap::new(),
            trigram_index: if enable_trigram {
                Some(DashMap::new())
            } else {
                None
            },
            files: DashMap::new(),
            path_to_id: DashMap::new(),
            next_file_id: AtomicU32::new(1),
            root_path: std::sync::RwLock::new(String::new()),
            word_regex: Regex::new(r"[a-zA-Z_][a-zA-Z0-9_]{2,}").unwrap(),
            memory_estimate: AtomicUsize::new(0),
        }
    }

    fn set_root(&self, root: String) {
        let mut root_path = self.root_path.write().unwrap();
        *root_path = root;
    }

    fn get_root(&self) -> String {
        self.root_path.read().unwrap().clone()
    }

    /// Get or create file ID for a path
    fn get_or_create_file_id(&self, path: &str) -> u32 {
        *self
            .path_to_id
            .entry(path.to_string())
            .or_insert_with(|| self.next_file_id.fetch_add(1, Ordering::SeqCst))
    }

    /// Add a word to the trigram index
    fn add_trigrams(&self, word: &str) {
        if let Some(ref trigram_index) = self.trigram_index {
            if word.len() >= 3 {
                let word_lower = word.to_lowercase();
                for i in 0..=word_lower.len().saturating_sub(3) {
                    let trigram = &word_lower[i..i + 3];
                    trigram_index
                        .entry(trigram.to_string())
                        .and_modify(|v| {
                            if !v.contains(&word_lower) {
                                v.push(word_lower.clone());
                            }
                        })
                        .or_insert_with(|| vec![word_lower.clone()]);
                }
            }
        }
    }

    /// Index a single file
    fn index_file(&self, file_path: &Path, max_file_size: u64) -> Result<(), String> {
        let path_str = file_path.to_string_lossy().to_string();

        let metadata = fs::metadata(file_path).map_err(|e| e.to_string())?;
        if metadata.len() > max_file_size {
            self.remove_file(&path_str);
            return Ok(());
        }

        let content = fs::read(file_path).map_err(|e| e.to_string())?;

        if content[..content.len().min(8192)].contains(&0) {
            self.remove_file(&path_str);
            return Ok(());
        }

        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        content.hash(&mut hasher);
        let fingerprint = hasher.finish();
        if let Some(id) = self.path_to_id.get(&path_str) {
            if self
                .files
                .get(id.value())
                .is_some_and(|file| file.fingerprint == fingerprint)
            {
                return Ok(());
            }
        }

        let Ok(text) = String::from_utf8(content) else {
            self.remove_file(&path_str);
            return Ok(());
        };

        self.remove_file(&path_str);

        let file_id = self.get_or_create_file_id(&path_str);
        let mut file_words: HashSet<String> = HashSet::new();

        // Index each line
        for (line_idx, line) in text.lines().enumerate() {
            for mat in self.word_regex.find_iter(line) {
                let word = mat.as_str();
                let column = mat.start();
                let normalized_word = word.to_lowercase();

                self.word_index
                    .entry(normalized_word.clone())
                    .or_default()
                    .push(WordLocation {
                        file_id,
                        line: line_idx + 1,
                        column: column + 1,
                    });

                self.add_trigrams(&normalized_word);
                file_words.insert(normalized_word);

                self.memory_estimate.fetch_add(
                    std::mem::size_of::<WordLocation>() + word.len(),
                    Ordering::Relaxed,
                );
            }
        }

        // Store file info
        self.files.insert(
            file_id,
            FileInfo {
                path: path_str.clone(),
                words: file_words,
                fingerprint,
            },
        );

        Ok(())
    }

    /// Remove a file from the index
    fn remove_file(&self, path: &str) {
        if let Some((_, file_id)) = self.path_to_id.remove(path) {
            if let Some((_, file_info)) = self.files.remove(&file_id) {
                // Remove all word entries for this file
                for word in file_info.words {
                    if let Some(mut locations) = self.word_index.get_mut(&word) {
                        locations.retain(|loc| loc.file_id != file_id);
                        if locations.is_empty() {
                            drop(locations);
                            self.word_index.remove(&word);
                        }
                    }
                }
            }
        }
    }

    /// Search for exact word matches
    fn search_exact(&self, query: &str, options: &SearchOptions) -> Vec<SearchResult> {
        let max_results = options.max_results.unwrap_or(DEFAULT_MAX_RESULTS);
        let mut results = Vec::new();

        let search_word = if options.case_sensitive {
            query.to_string()
        } else {
            query.to_lowercase()
        };

        // Check file pattern if specified
        let file_pattern = options
            .file_pattern
            .as_ref()
            .and_then(|p| globset::Glob::new(p).ok().map(|g| g.compile_matcher()));

        if let Some(locations) = self.word_index.get(&search_word) {
            for loc in locations.iter() {
                if results.len() >= max_results {
                    break;
                }

                if let Some(file_info) = self.files.get(&loc.file_id) {
                    // Filter by file pattern
                    if let Some(ref pattern) = file_pattern {
                        if !pattern.is_match(&file_info.path) {
                            continue;
                        }
                    }

                    // Get line content
                    if let Ok(line_content) = get_line_at(&file_info.path, loc.line) {
                        results.push(SearchResult {
                            path: file_info.path.clone(),
                            line_number: loc.line,
                            column: loc.column,
                            line_content,
                            score: 1.0,
                        });
                    }
                }
            }
        }

        results
    }

    /// Search using trigram index for fuzzy matching
    fn search_fuzzy(&self, query: &str, options: &SearchOptions) -> Vec<SearchResult> {
        let max_results = options.max_results.unwrap_or(DEFAULT_MAX_RESULTS);

        if query.len() < 3 {
            return self.search_exact(query, options);
        }

        let query_lower = query.to_lowercase();
        let mut candidate_words: Option<HashSet<String>> = None;

        // Find candidate words using trigrams
        if let Some(ref trigram_index) = self.trigram_index {
            for i in 0..=query_lower.len().saturating_sub(3) {
                let trigram = &query_lower[i..i + 3];

                if let Some(words) = trigram_index.get(trigram) {
                    let word_set: HashSet<String> = words.iter().cloned().collect();

                    candidate_words = match candidate_words {
                        Some(existing) => {
                            let intersection: HashSet<String> =
                                existing.intersection(&word_set).cloned().collect();
                            if intersection.is_empty() {
                                // No intersection, fall back to union
                                Some(existing.union(&word_set).cloned().collect())
                            } else {
                                Some(intersection)
                            }
                        }
                        None => Some(word_set),
                    };
                }
            }
        }

        let Some(candidates) = candidate_words else {
            return self.search_exact(query, options);
        };

        // Score and filter candidates
        let mut scored_results: Vec<(SearchResult, f32)> = Vec::new();

        // Check file pattern if specified
        let file_pattern = options
            .file_pattern
            .as_ref()
            .and_then(|p| globset::Glob::new(p).ok().map(|g| g.compile_matcher()));

        for word in candidates {
            if let Some(locations) = self.word_index.get(&word) {
                for loc in locations.iter() {
                    if scored_results.len() >= max_results * 2 {
                        break;
                    }

                    if let Some(file_info) = self.files.get(&loc.file_id) {
                        // Filter by file pattern
                        if let Some(ref pattern) = file_pattern {
                            if !pattern.is_match(&file_info.path) {
                                continue;
                            }
                        }

                        // Calculate relevance score
                        let score = calculate_score(query, &word);

                        if score > 0.3 {
                            if let Ok(line_content) = get_line_at(&file_info.path, loc.line) {
                                // Verify the query is actually in the line
                                let line_check = if options.case_sensitive {
                                    line_content.clone()
                                } else {
                                    line_content.to_lowercase()
                                };

                                if line_check.contains(&query_lower) {
                                    scored_results.push((
                                        SearchResult {
                                            path: file_info.path.clone(),
                                            line_number: loc.line,
                                            column: loc.column,
                                            line_content,
                                            score,
                                        },
                                        score,
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }

        // Sort by score and limit results
        scored_results.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap());
        scored_results.truncate(max_results);

        scored_results.into_iter().map(|(r, _)| r).collect()
    }

    /// Search with regex pattern
    fn search_regex(
        &self,
        pattern: &str,
        options: &SearchOptions,
    ) -> Result<Vec<SearchResult>, String> {
        let regex = if options.case_sensitive {
            Regex::new(pattern).map_err(|e| e.to_string())?
        } else {
            Regex::new(&format!("(?i){pattern}")).map_err(|e| e.to_string())?
        };

        let max_results = options.max_results.unwrap_or(DEFAULT_MAX_RESULTS);
        let mut results = Vec::new();

        // Check file pattern if specified
        let file_pattern = options
            .file_pattern
            .as_ref()
            .and_then(|p| globset::Glob::new(p).ok().map(|g| g.compile_matcher()));

        // Scan all indexed files (this is slower but necessary for regex)
        for entry in &self.files {
            if results.len() >= max_results {
                break;
            }

            let file_info = entry.value();

            // Filter by file pattern
            if let Some(ref pat) = file_pattern {
                if !pat.is_match(&file_info.path) {
                    continue;
                }
            }

            if let Ok(content) = fs::read_to_string(&file_info.path) {
                for (line_idx, line) in content.lines().enumerate() {
                    if results.len() >= max_results {
                        break;
                    }

                    if let Some(mat) = regex.find(line) {
                        results.push(SearchResult {
                            path: file_info.path.clone(),
                            line_number: line_idx + 1,
                            column: mat.start() + 1,
                            line_content: line.to_string(),
                            score: 1.0,
                        });
                    }
                }
            }
        }

        Ok(results)
    }

    /// Get statistics about the index
    fn stats(&self) -> IndexStats {
        IndexStats {
            total_files: self.files.len(),
            total_words: self.word_index.len(),
            memory_bytes: self.memory_estimate.load(Ordering::Relaxed),
            root_path: self.get_root(),
        }
    }

    /// Clear the entire index
    fn clear(&self) {
        self.word_index.clear();
        if let Some(ref trigram_index) = self.trigram_index {
            trigram_index.clear();
        }
        self.files.clear();
        self.path_to_id.clear();
        self.next_file_id.store(1, Ordering::SeqCst);
        self.memory_estimate.store(0, Ordering::Relaxed);
    }
}

/// Calculate relevance score between query and word
fn calculate_score(query: &str, word: &str) -> f32 {
    let query_lower = query.to_lowercase();
    let word_lower = word.to_lowercase();

    // Exact match
    if query_lower == word_lower {
        return 1.0;
    }

    // Prefix match
    if word_lower.starts_with(&query_lower) {
        return 0.9;
    }

    // Contains query
    if word_lower.contains(&query_lower) {
        return 0.8;
    }

    // Subsequence match
    if is_subsequence(&query_lower, &word_lower) {
        return 0.6;
    }

    // Calculate Levenshtein distance ratio
    let distance = levenshtein_distance(&query_lower, &word_lower);
    let max_len = query_lower.len().max(word_lower.len());

    if max_len == 0 {
        return 0.0;
    }

    #[allow(clippy::cast_precision_loss)]
    let similarity = 1.0 - (distance as f32 / max_len as f32);
    similarity * 0.5 // Scale down fuzzy matches
}

/// Check if query is a subsequence of word
fn is_subsequence(query: &str, word: &str) -> bool {
    let mut query_chars = query.chars();
    let mut current = query_chars.next();

    for c in word.chars() {
        if let Some(qc) = current {
            if qc == c {
                current = query_chars.next();
            }
        } else {
            break;
        }
    }

    current.is_none()
}

/// Calculate Levenshtein distance between two strings
fn levenshtein_distance(a: &str, b: &str) -> usize {
    let a_chars: Vec<char> = a.chars().collect();
    let b_chars: Vec<char> = b.chars().collect();
    let a_len = a_chars.len();
    let b_len = b_chars.len();

    if a_len == 0 {
        return b_len;
    }
    if b_len == 0 {
        return a_len;
    }

    let mut prev_row: Vec<usize> = (0..=b_len).collect();
    let mut curr_row = vec![0; b_len + 1];

    for i in 1..=a_len {
        curr_row[0] = i;
        for j in 1..=b_len {
            let cost = usize::from(a_chars[i - 1] != b_chars[j - 1]);
            curr_row[j] = (curr_row[j - 1] + 1)
                .min(prev_row[j] + 1)
                .min(prev_row[j - 1] + cost);
        }
        std::mem::swap(&mut prev_row, &mut curr_row);
    }

    prev_row[b_len]
}

/// Check if a file is binary by looking for null bytes in the first N bytes
#[allow(dead_code)]
fn is_binary_file(path: &Path) -> Result<bool, String> {
    use std::io::Read;
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut buf = [0u8; BINARY_CHECK_BYTES];
    let n = file.read(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf[..n].contains(&0))
}

/// Get the content of a specific line from a file
fn get_line_at(path: &str, line_number: usize) -> Result<String, String> {
    use std::io::BufRead;
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let reader = std::io::BufReader::new(file);
    let target = line_number.saturating_sub(1);
    reader
        .lines()
        .nth(target)
        .ok_or_else(|| "Line not found".to_string())?
        .map_err(|e| e.to_string())
}

/// Prune generated trees during traversal. File size is checked once in `index_file`.
fn collect_files(
    root: &Path,
    options: &IndexOptions,
    respect_gitignore: bool,
) -> Vec<std::path::PathBuf> {
    let exclude_dirs: HashSet<String> = options
        .exclude_dirs
        .as_ref()
        .map_or_else(HashSet::new, |v| v.iter().cloned().collect());

    let extensions: HashSet<String> = options
        .file_extensions
        .iter()
        .map(|e| e.to_lowercase())
        .collect();

    let mut files = Vec::new();

    let walker = ignore::WalkBuilder::new(root)
        .standard_filters(false)
        .git_ignore(respect_gitignore)
        .git_exclude(respect_gitignore)
        .require_git(false)
        .follow_links(false)
        .max_depth(Some(50))
        .filter_entry(move |entry| {
            entry.depth() == 0
                || !entry.file_type().is_some_and(|kind| kind.is_dir())
                || !exclude_dirs.contains(entry.file_name().to_string_lossy().as_ref())
        })
        .build();

    for entry in walker.flatten() {
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }

        // Check file extension
        if !extensions.is_empty() {
            let ext = entry
                .path()
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_lowercase);

            if ext.is_none_or(|e| !extensions.contains(&e)) {
                continue;
            }
        }

        files.push(entry.into_path());
    }

    files
}

/// Serialize operations before scheduling blocking work. Waiting behind a
/// large build must not occupy the window thread or an async executor thread.
pub struct IndexStore {
    index: Arc<tokio::sync::Mutex<InvertedIndex>>,
}

impl IndexStore {
    pub fn new(enable_trigram: bool) -> Self {
        Self {
            index: Arc::new(tokio::sync::Mutex::new(InvertedIndex::new(enable_trigram))),
        }
    }

    async fn run<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&InvertedIndex) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let index = Arc::clone(&self.index).lock_owned().await;
        tokio::task::spawn_blocking(move || operation(&index))
            .await
            .map_err(|err| format!("Index worker failed: {err}"))?
    }
}

impl InvertedIndex {
    fn sync(
        &self,
        root: &str,
        options: &IndexOptions,
        respect_gitignore: bool,
        rebuild: bool,
    ) -> Result<IndexStats, String> {
        let root_path = Path::new(root);
        if !root_path.is_dir() {
            return Err(format!("Index root is not a directory: {root}"));
        }

        let files = collect_files(root_path, options, respect_gitignore);
        let max_file_size = options.max_file_size.unwrap_or(DEFAULT_MAX_FILE_SIZE);
        if rebuild || self.get_root() != root {
            // Reserve CPU for the workbench and language services. Avoid
            // launching a global Rayon worker per logical core on startup.
            let pool = rayon::ThreadPoolBuilder::new()
                .num_threads(std::thread::available_parallelism().map_or(1, |n| n.get().min(2)))
                .build()
                .map_err(|err| err.to_string())?;
            self.clear();
            self.set_root(root.to_owned());
            pool.install(|| {
                files.par_iter().for_each(|path| {
                    let _ = self.index_file(path, max_file_size);
                });
            });
        } else {
            let current: HashSet<_> = files.iter().map(|file| file.to_string_lossy()).collect();
            let deleted: Vec<_> = self
                .path_to_id
                .iter()
                .filter(|entry| !current.contains(entry.key().as_str()))
                .map(|entry| entry.key().clone())
                .collect();
            for path in deleted {
                self.remove_file(&path);
            }
            // Keep removals serial to avoid racing the last posting for a word.
            for file in &files {
                let _ = self.index_file(file, max_file_size);
            }
        }
        Ok(self.stats())
    }
}

fn respect_gitignore(settings: &SettingsStore) -> bool {
    // Older settings panels persisted the toggle as a string.
    settings.inner.read().map_or(true, |settings| {
        settings
            .get_raw("sidex.indexing.respectGitignore")
            .is_none_or(|value| value != false && value != "false")
    })
}

#[tauri::command]
pub async fn index_build(
    state: State<'_, Arc<IndexStore>>,
    settings: State<'_, Arc<SettingsStore>>,
    root: String,
    options: Option<IndexOptions>,
) -> Result<IndexStats, String> {
    let respect = respect_gitignore(&settings);
    state
        .run(move |index| index.sync(&root, &options.unwrap_or_default(), respect, true))
        .await
}

#[tauri::command]
pub async fn index_refresh(
    state: State<'_, Arc<IndexStore>>,
    settings: State<'_, Arc<SettingsStore>>,
    root: String,
    options: Option<IndexOptions>,
) -> Result<IndexStats, String> {
    let respect = respect_gitignore(&settings);
    state
        .run(move |index| index.sync(&root, &options.unwrap_or_default(), respect, false))
        .await
}

/// Search the index
#[tauri::command]
pub async fn index_search(
    state: State<'_, Arc<IndexStore>>,
    query: String,
    options: Option<SearchOptions>,
) -> Result<Vec<SearchResult>, String> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    state
        .run(move |index| {
            let options = options.unwrap_or_default();
            if options.regex {
                index.search_regex(&query, &options)
            } else if options.whole_word {
                Ok(index.search_exact(&query, &options))
            } else {
                Ok(index.search_fuzzy(&query, &options))
            }
        })
        .await
}

/// Update index for changed files
#[tauri::command]
pub async fn index_update(
    state: State<'_, Arc<IndexStore>>,
    changes: Vec<FileChange>,
) -> Result<(), String> {
    state
        .run(move |index| {
            for change in changes {
                match change.change_type.as_str() {
                    "created" | "modified" => {
                        let path = Path::new(&change.path);
                        if path.exists() {
                            index.index_file(path, DEFAULT_MAX_FILE_SIZE)?;
                        }
                    }
                    "deleted" => index.remove_file(&change.path),
                    _ => {}
                }
            }
            Ok(())
        })
        .await
}

#[tauri::command]
pub async fn index_stats(state: State<'_, Arc<IndexStore>>) -> Result<IndexStats, String> {
    state.run(|index| Ok(index.stats())).await
}

#[tauri::command]
pub async fn index_clear(state: State<'_, Arc<IndexStore>>) -> Result<(), String> {
    state
        .run(|index| {
            index.clear();
            Ok(())
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn index_work_leaves_the_event_loop_free_and_serializes_mutations() {
        let store = IndexStore::new(false);
        let caller = std::thread::current().id();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (resume, wait) = std::sync::mpsc::channel();
        let worker = store.run(move |index| {
            assert_ne!(std::thread::current().id(), caller);
            started.send(()).unwrap();
            wait.recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            index.set_root("complete".into());
            Ok(())
        });
        let next = async {
            ready.await.unwrap();
            // A window event must be able to run during indexing.
            resume.send(()).unwrap();
            store.run(|index| Ok(index.stats())).await
        };
        let (first, second) = tokio::join!(worker, next);
        first.unwrap();
        assert_eq!(second.unwrap().root_path, "complete");
    }

    #[test]
    fn android_index_skips_generated_trees_and_refreshes_ignore_rules() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let root = dir.join("build"); // The selected root itself must not be filtered.
        for path in [
            "app/src/main/Main.kt",
            "lib/src/Lib.java",
            "settings.gradle.kts",
            "app/src/main/AndroidManifest.xml",
            "app/build/classes/Generated.java",
            ".gradle/8/cache.kt",
            ".kotlin/sessions/file.kt",
            "app/.cxx/debug/temp.kt",
            "app/.externalNativeBuild/file.kt",
            ".repo/projects/tmp.kt",
            "out/soong/temp.kt",
            "app/generated/file.kt",
            "lib/generated/file.kt",
        ] {
            let file = root.join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "class MainActivity").unwrap();
        }
        fs::write(root.join("app/.gitignore"), "generated/\n").unwrap();
        let root = root.to_str().unwrap();
        let options = IndexOptions {
            file_extensions: vec!["kt".into(), "java".into(), "kts".into(), "xml".into()],
            ..IndexOptions::default()
        };
        let index = InvertedIndex::new(false);
        let stats = index.sync(root, &options, true, true).unwrap();
        assert_eq!(stats.total_files, 5);
        assert_eq!(
            index
                .search_exact("MainActivity", &SearchOptions::default())
                .len(),
            5
        );
        fs::write(dir.join("build/.gitignore"), "lib/generated/\n").unwrap();
        let refreshed = index.sync(root, &options, true, false).unwrap();
        assert_eq!(refreshed.total_files, 4);
        assert_eq!(
            index
                .search_exact("MainActivity", &SearchOptions::default())
                .len(),
            4
        );
        assert_eq!(
            index
                .sync(root, &options, false, false)
                .unwrap()
                .total_files,
            6
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ignore_preference_accepts_boolean_and_persisted_text() {
        let settings = SettingsStore::new();
        assert!(respect_gitignore(&settings));
        for (raw, expected) in [
            (serde_json::json!(false), false),
            (serde_json::json!("false"), false),
            (serde_json::json!(true), true),
        ] {
            settings
                .inner
                .write()
                .unwrap()
                .set("sidex.indexing.respectGitignore", raw);
            assert_eq!(respect_gitignore(&settings), expected);
        }
    }

    #[test]
    fn test_calculate_score() {
        assert!((calculate_score("hello", "hello") - 1.0).abs() < f32::EPSILON);
        assert!((calculate_score("hel", "hello") - 0.9).abs() < f32::EPSILON);
        assert!(calculate_score("ell", "hello") > 0.5);
    }

    #[test]
    fn test_is_subsequence() {
        assert!(is_subsequence("abc", "aabbcc"));
        assert!(!is_subsequence("abc", "acb"));
        assert!(is_subsequence("", "anything"));
    }

    #[test]
    fn test_levenshtein_distance() {
        assert_eq!(levenshtein_distance("kitten", "sitting"), 3);
        assert_eq!(levenshtein_distance("", ""), 0);
        assert_eq!(levenshtein_distance("a", ""), 1);
        assert_eq!(levenshtein_distance("", "a"), 1);
    }
}
