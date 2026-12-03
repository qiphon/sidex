use lsp_types::{Position, Range};
use sidex_lsp::document_sync::{apply_document_changes, ChangeEvent};

fn edit(start: (u32,u32), end: (u32,u32), text: &str) -> ChangeEvent {
    ChangeEvent { range: Some(Range::new(Position::new(start.0,start.1), Position::new(end.0,end.1))), text: text.into() }
}

#[test]
fn applies_ordered_utf16_changes_across_crlf() {
    let original = "😀abc\r\n中文";
    let changes = [edit((0,2),(0,5),"x"), edit((1,1),(1,2),"字"), edit((0,3),(1,0),"\n")];
    assert_eq!(apply_document_changes(original,&changes).unwrap(), "😀x\n中字");
}

#[test]
fn invalid_range_rejects_entire_transaction() {
    let original = "😀abc";
    assert!(apply_document_changes(original,&[edit((0,2),(0,3),"x"),edit((0,1),(0,2),"!")]).is_err());
    assert!(apply_document_changes(original,&[edit((1,0),(1,1),"x")]).is_err());
    assert!(apply_document_changes(original,&[edit((0,4),(0,2),"x")]).is_err());
}
