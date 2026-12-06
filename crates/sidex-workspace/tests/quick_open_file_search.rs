use sidex_workspace::search::{search_files, FileSearchOptions};
use std::fs;
use tempfile::TempDir;

fn fixture(paths: &[&str]) -> TempDir {
    let dir = TempDir::new().unwrap();
    for name in paths {
        let path = dir.path().join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "").unwrap();
    }
    dir
}

#[test]
fn quick_open_matches_all_keywords_in_filename_and_relative_path() {
    let dir = fixture(&["apps/live-sss/src/tracker/userLevel.tracker.ts", "apps/other/userLevel.tracker.ts", "apps/live-sss/src/tracker/preheat.tracker.ts"]);
    for query in ["userLevel live-sss", "live-sss userLevel", "  LIVE-SSS   userLevel  ", "usrLvl live-sss", "live-sss\tuserLevel", "live-sss/src userLevel", "live-sss\\src userLevel"] {
        let results = search_files(dir.path(), query, None);
        assert_eq!(results.len(), 1, "{query}: {results:?}");
        assert_eq!(results[0].name, "userLevel.tracker.ts");
    }
    assert!(search_files(dir.path(), "userLevel nonexistent", None).is_empty());
}

#[test]
fn quick_open_filters_before_result_limit() {
    let dir = fixture(&["common/tracker.ts", "other/tracker.ts", "unique/tracker.ts", "unique/other.ts"]);
    let options = FileSearchOptions { max_results: Some(1), ..Default::default() };
    let results = search_files(dir.path(), "tracker unique", Some(&options));
    assert_eq!(results.len(), 1);
    assert!(results[0].path.ends_with(&format!("unique{}tracker.ts", std::path::MAIN_SEPARATOR)));
}

#[test]
fn quick_open_keeps_matching_file_beyond_first_512_candidates() {
    let dir = fixture(&["unique/tracker.ts"]);
    for index in 0..=520 {
        let parent = dir.path().join(format!("common-{index:03}"));
        fs::create_dir(&parent).unwrap();
        fs::write(parent.join("tracker.ts"), "").unwrap();
    }
    let options = FileSearchOptions { max_results: Some(512), ..Default::default() };
    let results = search_files(dir.path(), "tracker unique", Some(&options));
    assert_eq!(results.len(), 1);
    assert!(results[0].path.ends_with(&format!("unique{}tracker.ts", std::path::MAIN_SEPARATOR)));
}

#[test]
fn quick_open_normalizes_wildcards_and_supports_quoted_terms() {
    let dir = fixture(&["services/UserTracker.ts", "services/Unrelated.ts", "页面/用户列表.ts"]);
    for query in ["tracker user", "user* track", "\"User\" services", "services UserTracker.ts#"] {
        let results = search_files(dir.path(), query, None);
        assert_eq!(results.len(), 1, "{query}: {results:?}");
        assert_eq!(results[0].name, "UserTracker.ts");
    }
    assert!(search_files(dir.path(), "\"Usr\" services", None).is_empty());
    assert_eq!(search_files(dir.path(), "用户 页面", None)[0].name, "用户列表.ts");
}

#[test]
fn quick_open_unicode_terms_match_characters_not_utf8_byte_fragments() {
    let dir = fixture(&["services/État.ts", "services/è©.ts"]);
    let results = search_files(dir.path(), "é services", None);
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].name, "État.ts");
}

#[test]
fn quick_open_prefers_filename_and_keeps_excluded_directories_out() {
    let dir = fixture(&["tracker.ts", "tracker/abc.ts", "node_modules/tracker.ts", ".hidden/tracker.ts", "other/trackerBackup.ts"]);
    let results = search_files(dir.path(), "tracker", None);
    assert_eq!(results[0].name, "tracker.ts");
    assert_eq!(results.len(), 3);
    assert!(results.iter().all(|r| !r.path.contains("node_modules") && !r.path.contains(".hidden")));
    assert_eq!(search_files(dir.path(), "  ", None).len(), 3);
}

#[test]
fn vscode_candidate_discovery_obeys_ignore_options_without_hardcoded_build_excludes() {
    use sidex_workspace::search::{quick_open_file_candidates, QuickOpenOptions};
    let dir = fixture(&[".gitignore", ".vscode/settings.json", "src/main.ts", "dist/output.js", "ignored/no.ts", "node_modules/pkg/index.js"]);
    fs::write(dir.path().join(".gitignore"), "ignored/\n").unwrap();
    let paths = quick_open_file_candidates(dir.path(), &QuickOpenOptions::default()).unwrap();
    assert!(paths.iter().any(|p| p.ends_with(".vscode/settings.json") || p.ends_with(".vscode\\settings.json")));
    assert!(paths.iter().any(|p| p.ends_with("output.js")));
    assert!(!paths.iter().any(|p| p.ends_with("no.ts")));
    let options = QuickOpenOptions { disregard_ignore_files: true, prune_directories: vec!["node_modules".into()], ..Default::default() };
    let paths = quick_open_file_candidates(dir.path(), &options).unwrap();
    assert!(paths.iter().any(|p| p.ends_with("no.ts")));
    assert!(!paths.iter().any(|p| p.contains("node_modules")));
}

#[test]
fn vscode_candidate_discovery_includes_all_files_and_deep_nesting() {
    use sidex_workspace::search::{quick_open_file_candidates, QuickOpenOptions};
    let dir = fixture(&[]);
    for i in 0..700 { fs::write(dir.path().join(format!("item{i:03}.ts")), "").unwrap(); }
    let deep = dir.path().join(vec!["nested"; 24].join("/")).join("deep.ts");
    fs::create_dir_all(deep.parent().unwrap()).unwrap();
    fs::write(&deep, "").unwrap();
    let paths = quick_open_file_candidates(dir.path(), &QuickOpenOptions::default()).unwrap();
    assert_eq!(paths.len(), 701);
    assert!(paths.iter().any(|p| p.ends_with("deep.ts")));
}
