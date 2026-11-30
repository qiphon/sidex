#![cfg(unix)]
#[path = "../../src-tauri/src/cli/install.rs"]
mod install;

#[test]
fn prefers_macos_path_and_uninstalls_only_its_own_link() {
    let root = std::env::temp_dir().join(format!("sidex-cli-path-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let binary = root.join("SideX");
    std::fs::write(&binary, b"test").unwrap();
    let preferred = root.join("usr/local/bin");
    let link = install::install_default(&binary, &root, Some(&preferred)).unwrap();
    assert_eq!(link, preferred.join("sidex"));
    assert_eq!(std::fs::read_link(&link).unwrap(), binary);
    assert!(install::uninstall_default(&binary, &root, Some(&preferred)).unwrap());
    std::fs::write(&link, b"unrelated").unwrap();
    assert!(install::install_default(&binary, &root, Some(&preferred)).is_err());
    assert!(!install::uninstall_default(&binary, &root, Some(&preferred)).unwrap());
    assert_eq!(std::fs::read(&link).unwrap(), b"unrelated");
    std::fs::remove_dir_all(root).unwrap();
}
