use sidex_lsp::document_sync::{compute_incremental_changes, ChangeEvent};

fn only_change(old: &str, new: &str) -> ChangeEvent {
    let mut changes = compute_incremental_changes(old, new);
    assert_eq!(changes.len(), 1);
    changes.remove(0)
}

#[test]
fn p0_sync_identical_version_sends_nothing() {
    assert!(compute_incremental_changes("中文😀\r\nhello", "中文😀\r\nhello").is_empty());
}

#[test]
fn p0_sync_single_character_in_large_file_has_small_payload() {
    let old = format!("{}\nconst value = 1;\n{}", "// line\n".repeat(10_000), "// line\n".repeat(10_000));
    let new = old.replace("value = 1", "value = 2");
    let change = only_change(&old, &new);
    assert_eq!(change.text, "2");
    let range = change.range.expect("a small edit must be incremental");
    assert_eq!(range.start.line, 10_001);
    assert_eq!(range.end.character - range.start.character, 1);
    assert!(serde_json::to_string(&change).unwrap().len() < 256);
}

#[test]
fn p0_sync_utf16_position_after_astral_character() {
    let change = only_change("// 😀 value=1", "// 😀 value=2");
    let range = change.range.unwrap();
    assert_eq!(range.start.character, 12);
    assert_eq!(range.end.character, 13);
    assert_eq!(change.text, "2");
}

#[test]
fn p0_sync_replacement_with_shared_utf8_prefix_is_boundary_safe() {
    let change = only_change("const s = '😀';", "const s = '😁';");
    assert_eq!(change.text, "😁");
    let range = change.range.unwrap();
    assert_eq!(range.start.character, 11);
    assert_eq!(range.end.character, 13);
}

#[test]
fn p0_sync_crlf_multiline_delete_tracks_old_range() {
    let change = only_change("alpha\r\nbeta\r\ngamma", "alpha\r\ngamma");
    let range = change.range.unwrap();
    assert_eq!(change.text, "");
    assert_eq!(range.start.line, 1);
    assert_eq!(range.start.character, 0);
    assert_eq!(range.end.line, 2);
    assert_eq!(range.end.character, 0);
}

#[test]
fn p0_sync_undo_restores_original_unicode_content() {
    let before = "const label = 'α😀';";
    let after = "const label = 'α😀新';";
    let forward = only_change(before, after);
    let undo = only_change(after, before);
    assert_eq!(forward.text, "新");
    assert_eq!(undo.text, "");
    let forward_range = forward.range.unwrap();
    let reverse_range = undo.range.unwrap();
    assert_eq!(forward_range.start, reverse_range.start);
    assert_eq!(reverse_range.end.character - reverse_range.start.character, 1);
    assert_eq!(forward_range.start.character, 18);
}
