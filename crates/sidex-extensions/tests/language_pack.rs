use sidex_extensions::paths::read_language_pack;
use std::fs;

#[test]
fn prefer_platform_extensions_then_legacy_and_preserve_mixed_case_ids() {
    let tmp = tempfile::tempdir().unwrap();
    let current = tmp.path().join("current");
    let legacy = tmp.path().join("legacy");
    let lookup = || read_language_pack(&[current.clone(), legacy.clone()], "Test.zh-Hans");
    assert_eq!(lookup(), None);
    for (root, id, contents) in [
        (&legacy, "Test.zh-Hans", "legacy"),
        (&current, "test.zh-hans", "current"),
    ] {
        let path = root.join(id).join("translations");
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("main.i18n.json"), contents).unwrap();
        assert_eq!(lookup().as_deref(), Some(contents));
    }
    let misplaced = current.join("translations");
    fs::create_dir_all(&misplaced).unwrap();
    fs::write(misplaced.join("main.i18n.json"), "misplaced").unwrap();
    assert!(read_language_pack(std::slice::from_ref(&current), ".").is_none());
    for id in ["../legacy/Test.zh-Hans", "/etc", "test.zh-hans/.", ".."] {
        assert!(read_language_pack(std::slice::from_ref(&current), id).is_none());
    }
}
