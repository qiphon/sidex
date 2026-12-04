// Test the real index with temporary files; no remote services/credentials.
use sidex_context::chunker::{Chunk, ChunkKind};
use sidex_context::index::incremental::IncrementalIndexer;
use sidex_context::search::bm25::Bm25Index;
use std::fs;
use std::time::{Duration, Instant};

fn fixture() -> (tempfile::TempDir, IncrementalIndexer) {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("a.rs"), "pub fn alpha() -> &'static str { \"redtoken\" }").unwrap();
    fs::write(dir.path().join("b.rs"), "pub fn beta() -> &'static str { \"retainedtoken\" }").unwrap();
    let mut index = IncrementalIndexer::new(dir.path());
    index.full_index().unwrap();
    assert_eq!(index.file_count(), 2);
    (dir, index)
}

fn contains(index: &IncrementalIndexer, word: &str, file: &str) -> bool {
    index.search(word, 10).iter().any(|(chunk, _)| chunk.file_path == file && chunk.content.contains(word))
}

#[test]
fn p0_index_unchanged_refresh_does_no_file_work() {
    let (_dir, mut index) = fixture();
    let stats = index.update().unwrap();
    assert_eq!(stats.files_updated, 0);
    assert_eq!(stats.files_removed, 0);
    assert!(contains(&index, "redtoken", "a.rs"));
}

#[test]
fn p0_index_refresh_hashes_only_changed_files() {
    let (dir, mut index) = fixture();
    assert_eq!(index.update().unwrap().files_hashed, 0);
    fs::write(dir.path().join("a.rs"), "pub fn alpha() { let changed = 12345; }").unwrap();
    let stats = index.update().unwrap();
    assert_eq!(stats.files_hashed, 1);
    assert_eq!(stats.files_updated, 1);
    assert_eq!(index.update().unwrap().files_hashed, 0);
}

#[test]
fn p0_index_periodic_refresh_detects_single_edit_without_watcher() {
    let (dir, mut index) = fixture();
    assert!(!index.is_watching());
    let previous: Vec<_> = index.chunks().iter().filter(|c| c.file_path == "b.rs").map(|c| c.id.clone()).collect();
    fs::write(dir.path().join("a.rs"), "pub fn alpha() -> &'static str { \"bluetoken\" }").unwrap();
    let stats = index.update().unwrap();
    assert_eq!(stats.files_updated, 1, "periodic delta check must not miss edits without a native watcher");
    assert_eq!(stats.files_removed, 0);
    assert!(contains(&index, "bluetoken", "a.rs"));
    assert!(!contains(&index, "redtoken", "a.rs"));
    let current: Vec<_> = index.chunks().iter().filter(|c| c.file_path == "b.rs").map(|c| c.id.clone()).collect();
    assert_eq!(current, previous, "unchanged chunks must retain their identities");
}

#[test]
fn p0_index_periodic_refresh_handles_create_delete_and_rename() {
    let (dir, mut index) = fixture();
    fs::rename(dir.path().join("b.rs"), dir.path().join("c.rs")).unwrap();
    fs::remove_file(dir.path().join("a.rs")).unwrap();
    fs::write(dir.path().join("d.rs"), "pub fn delta() -> &'static str { \"newtoken\" }").unwrap();
    let stats = index.update().unwrap();
    assert_eq!(stats.files_updated, 2);
    assert_eq!(stats.files_removed, 2);
    assert_eq!(index.file_count(), 2);
    assert!(contains(&index, "retainedtoken", "c.rs"));
    assert!(contains(&index, "newtoken", "d.rs"));
    assert!(!index.chunks().iter().any(|c| c.file_path == "a.rs" || c.file_path == "b.rs"));
}

#[test]
fn p0_index_identical_content_write_is_not_reparsed() {
    let (dir, mut index) = fixture();
    let path = dir.path().join("a.rs");
    let data = fs::read(&path).unwrap();
    fs::write(&path, data).unwrap();
    let stats = index.update().unwrap();
    assert_eq!(stats.files_updated, 0, "content hash should avoid reprocessing unchanged bytes");
    assert_eq!(stats.files_removed, 0);
    assert!(contains(&index, "redtoken", "a.rs"));
}

fn chunk(i: usize, file: String) -> Chunk {
    let content = format!("fn buildCacheEntry{i}(sample_key: &str) {{ let sample_value = sample_key.to_string(); let cache_entry = sample_value; store(cache_entry); }}");
    Chunk {
        id: format!("chunk-{i}"), file_path: file, start_line: 1, end_line: 1,
        kind: ChunkKind::Function, name: Some(format!("buildCacheEntry{i}")), language: "rust".into(),
        content, content_hash: format!("hash-{i}"), parent_name: None, signature: None,
    }
}

#[test]
fn p0_index_incremental_scores_equal_fresh_build() {
    let a = chunk(1, "src/first.rs".into());
    let b = chunk(2, "src/second.rs".into());
    let mut incremental = Bm25Index::build(vec![a.clone()]);
    incremental.add_chunks(vec![b.clone()]);
    let fresh = Bm25Index::build(vec![a, b]);
    let ordered = |index: &Bm25Index| {
        let mut values: Vec<_> = index.search("cache entry sample", 10).iter().map(|(c, score)| (c.id.clone(), *score)).collect();
        values.sort_by(|a, b| a.0.cmp(&b.0));
        values
    };
    let left = ordered(&incremental);
    let right = ordered(&fresh);
    assert_eq!(left.len(), right.len());
    assert!(!left.is_empty());
    for ((left_id, left_score), (right_id, right_score)) in left.iter().zip(right.iter()) {
        assert_eq!(left_id, right_id);
        assert!((left_score - right_score).abs() < 1e-9, "incremental score differs from fresh index for {left_id}: {left_score} vs {right_score}");
    }
}

#[test]
fn p0_index_single_file_removal_is_much_cheaper_than_full_rebuild() {
    let chunks: Vec<_> = (0..12_000).map(|i| chunk(i, format!("src/file{i}.rs"))).collect();
    let mut build_times: Vec<Duration> = Vec::new();
    let mut remove_times: Vec<Duration> = Vec::new();
    for _ in 0..3 {
        let copy = chunks.clone();
        let start = Instant::now();
        let mut index = Bm25Index::build(copy);
        build_times.push(start.elapsed());
        let start = Instant::now();
        index.remove_file("src/file6000.rs");
        remove_times.push(start.elapsed());
        assert_eq!(index.chunk_count(), chunks.len() - 1);
        assert!(!index.chunks().iter().any(|c| c.file_path == "src/file6000.rs"));
    }
    build_times.sort_unstable();
    remove_times.sort_unstable();
    let ratio = remove_times[1].as_secs_f64() / build_times[1].as_secs_f64();
    eprintln!("full={:?} one-file={:?} ratio={ratio:.3}", build_times[1], remove_times[1]);
    assert!(ratio <= 0.6, "single-file removal appears to rebuild the entire index ({ratio:.3}x)");
}
