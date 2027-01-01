use serde_json::{json, Value};
use sidex_workspace::search::SearchEngine;
use std::{fs, path::Path};
use tempfile::tempdir;

fn find(root: &Path, pattern: &str, opts: Value) -> Vec<Value> {
    let options = serde_json::from_value(opts).unwrap();
    SearchEngine::search_with_options_for_editor(root, pattern, &options)
        .unwrap()
        .into_iter()
        .map(|hit| serde_json::to_value(hit).unwrap())
        .collect()
}

#[test]
fn closed_files_have_precise_utf16_ranges_including_bom_and_regex_lengths() {
    let dir = tempdir().unwrap();
    fs::write(dir.path().join("a.ts"), "\u{feff}中文fooABCD\r\n😀foo!\r\n").unwrap();
    let hits = find(dir.path(), "f[o]+", json!({"is_regex": true}));
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0]["line_content"], "中文fooABCD");
    for hit in &hits {
        assert_eq!(hit["column"], 2);
        assert_eq!(hit["end_column"], 5);
        assert_eq!(hit["match_length"], 3);
    }
    let hit = &find(dir.path(), "中文", json!({"case_sensitive": true}))[0];
    assert_eq!(hit["column"], 0);
    assert_eq!(hit["match_length"], 2);
    assert_eq!(
        find(dir.path(), "foo", json!({"whole_word": true})).len(),
        1
    );
    assert!(find(
        dir.path(),
        "foo|bar",
        json!({"whole_word": true, "is_regex": true, "case_sensitive": true})
    )
    .iter()
    .all(|m| m["line_number"] == 2));
}

#[test]
fn multiline_search_normalizes_crlf_tracks_context_and_does_not_repeat_matched_lines() {
    let dir = tempdir().unwrap();
    fs::write(
        dir.path().join("a.ts"),
        "before\r\n😀foo\r\n中文bar!\r\nmid\r\nfoo\r\n中文bar\r\nafter\r\n",
    )
    .unwrap();
    let hits = find(
        dir.path(),
        r"foo\n中文b[a-z]+",
        json!({"is_regex": true, "is_multiline": true, "context_lines": 2}),
    );
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0]["line_number"], 2);
    assert_eq!(hits[0]["end_line_number"], 3);
    assert_eq!(hits[0]["line_content"], "😀foo\n中文bar!");
    assert_eq!(hits[0]["column"], 2);
    assert_eq!(hits[0]["end_column"], 5);
    let context: Vec<_> = hits
        .iter()
        .flat_map(|h| {
            h["context"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| c["text"].as_str().unwrap())
        })
        .collect();
    assert_eq!(context, ["before", "mid", "after"]);
    assert_eq!(find(dir.path(), "foo\n中文bar", json!({})).len(), 2);
    assert_eq!(find(dir.path(), "foo", json!({"max_results": 1})).len(), 1);
}

#[test]
fn search_respects_ignore_switches_directory_globs_and_sibling_exclusions_before_limit() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("build")).unwrap();
    fs::write(root.join(".gitignore"), "ignored.ts\n").unwrap();
    for name in [
        "ignored.ts",
        "build/demo.ts",
        "kept.TS",
        "gen.js",
        "gen.ts",
        "extra.js",
    ] {
        fs::write(root.join(name), "needle").unwrap();
    }
    let mut options = json!({"include":["**/*.ts"],"exclude":["**/build"],"ignore_glob_case":true});
    let hits = find(root, "needle", options.clone());
    assert_eq!(hits.len(), 2);
    assert!(hits
        .iter()
        .any(|h| h["path"].as_str().unwrap().ends_with("kept.TS")));
    options["disregard_ignore_files"] = true.into();
    assert_eq!(find(root, "needle", options).len(), 3);
    let hits = find(
        root,
        "needle",
        json!({"include":["**/*.js"],"sibling_excludes":[{"pattern":"**/*.js","when":"$(basename).ts"}],"max_results":1}),
    );
    assert_eq!(hits.len(), 1);
    assert!(hits[0]["path"].as_str().unwrap().ends_with("extra.js"));
}

#[test]
fn long_line_previews_are_bounded_without_moving_the_edit() {
    let dir = tempdir().unwrap();
    let line = format!(
        "{}foo{}foo{}",
        "😀中".repeat(1_000),
        "x".repeat(8_000),
        "中".repeat(1_000)
    );
    fs::write(dir.path().join("long.ts"), line).unwrap();
    let hits = find(dir.path(), "foo", json!({"preview_chars": 100}));
    assert_eq!(hits.len(), 2);
    for (hit, start) in hits.iter().zip([3_000, 11_003]) {
        assert_eq!(hit["column"], start);
        assert_eq!(hit["end_column"], start + 3);
        let preview = hit["line_content"].as_str().unwrap();
        assert!(preview.len() < 500);
        let (prefix, _) = preview.split_once("foo").unwrap();
        assert_eq!(hit["preview_column"], prefix.encode_utf16().count());
    }
}

#[test]
fn whole_word_matches_editor_separators_and_counts_only_accepted_matches() {
    let dir = tempdir().unwrap();
    fs::write(dir.path().join("strings"), "foo-bar\nfoo_bar\nC++\n中文foo").unwrap();
    let opts = json!({"whole_word":true, "word_separators":"_+", "max_results":1});
    let hits = find(dir.path(), "foo", opts.clone());
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["line_number"], 2);
    assert_eq!(find(dir.path(), "C++", opts).len(), 1);
}
