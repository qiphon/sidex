// An actual TsrsSession communicates over stdio with a deterministic local LSP
// fixture. The fixture exposes the received messages, not a fake client.
#![cfg(unix)]
use serde_json::{json, Value};
use sidex_lsp::tsrs::TsrsSession;
use std::path::Path;

const URI: &str = "file:///p0/a.ts";

fn session(mode: &str) -> TsrsSession {
    let probe = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/p0_lsp_probe.py");
    TsrsSession::start(probe.to_str().unwrap(), &format!("file:///p0/{mode}")).unwrap()
}

fn events(session: &mut TsrsSession) -> Vec<Value> {
    session.request("textDocument/hover", json!({"textDocument":{"uri":URI},"position":{"line":0,"character":0}}))
        .unwrap()["events"].as_array().unwrap().clone()
}

#[test]
fn p0_tsrs_open_once_and_no_duplicate_unchanged_notification() {
    let mut s = session("incremental");
    s.sync(URI, "typescript", "const a = 1;").unwrap();
    s.sync(URI, "typescript", "const a = 1;").unwrap();
    let recorded = events(&mut s);
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0]["method"], "textDocument/didOpen");
    assert_eq!(recorded[0]["params"]["textDocument"]["text"], "const a = 1;");
}

#[test]
fn p0_tsrs_incremental_capability_transmits_only_changed_range() {
    for mode in ["incremental", "numeric"] {
        let mut s = session(mode);
        let old = format!("const a = 1;\n{}", "// retained\n".repeat(10_000));
        let new = old.replacen("a = 1", "a = 2", 1);
        s.sync(URI, "typescript", &old).unwrap();
        s.sync(URI, "typescript", &new).unwrap();
        let recorded = events(&mut s);
        let change = &recorded[1]["params"]["contentChanges"][0];
        assert_eq!(recorded[1]["params"]["textDocument"]["version"], 2);
        assert_eq!(change["text"], "2", "{mode}: must not transmit the unchanged file");
        assert_eq!(change["range"], json!({"start":{"line":0,"character":10},"end":{"line":0,"character":11}}));
    }
}

#[test]
fn p0_tsrs_full_only_capability_retains_compatible_full_text() {
    let mut s = session("full");
    s.sync(URI, "typescript", "const a = 1;").unwrap();
    s.sync(URI, "typescript", "const a = 2;").unwrap();
    let recorded = events(&mut s);
    let change = &recorded[1]["params"]["contentChanges"][0];
    assert_eq!(change["text"], "const a = 2;");
    assert!(change.get("range").is_none(), "full-only clients must not receive ranges");
}

#[test]
fn p0_tsrs_close_and_reopen_resets_version_and_content() {
    let mut s = session("incremental");
    s.sync(URI, "typescript", "const value = 1;").unwrap();
    s.sync(URI, "typescript", "const value = 2;").unwrap();
    s.close(URI).unwrap();
    s.sync(URI, "typescript", "const fresh = 3;").unwrap();
    let recorded = events(&mut s);
    assert_eq!(recorded.iter().map(|event| event["method"].as_str().unwrap()).collect::<Vec<_>>(),
        ["textDocument/didOpen", "textDocument/didChange", "textDocument/didClose", "textDocument/didOpen"]);
    assert_eq!(recorded[3]["params"]["textDocument"]["version"], 1);
    assert_eq!(recorded[3]["params"]["textDocument"]["text"], "const fresh = 3;");
}

#[test]
fn p0_tsrs_incremental_changes_preserve_unicode_and_version_order() {
    let mut s = session("incremental");
    s.sync(URI, "typescript", "const s = '😀';").unwrap();
    s.sync(URI, "typescript", "const s = '😁';").unwrap();
    s.sync(URI, "typescript", "const s = '😁新';").unwrap();
    let recorded = events(&mut s);
    assert_eq!(recorded[1]["params"]["textDocument"]["version"], 2);
    assert_eq!(recorded[2]["params"]["textDocument"]["version"], 3);
    assert_eq!(recorded[1]["params"]["contentChanges"][0]["text"], "😁");
    assert_eq!(recorded[1]["params"]["contentChanges"][0]["range"]["end"]["character"], 13);
    assert_eq!(recorded[2]["params"]["contentChanges"][0]["text"], "新");
    assert_eq!(recorded[2]["params"]["contentChanges"][0]["range"]["start"]["character"], 13);
}
