#[cfg(unix)]
#[path = "../../src-tauri/src/cli/install.rs"]
mod install;

#[cfg(unix)]
#[test]
fn installs_idempotently_and_never_overwrites_an_unrelated_command() {
    use std::fs;
    let root = std::env::temp_dir().join(format!("sidex-cli-install-test-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let executable = root.join("SideX");
    fs::write(&executable, b"test").unwrap();
    let bin = root.join("bin");
    let link = bin.join("sidex");
    install::install_link(&executable, &bin).unwrap();
    install::install_link(&executable, &bin).unwrap();
    assert_eq!(fs::read_link(&link).unwrap(), executable);
    assert!(install::uninstall_link(&executable, &bin).unwrap());
    fs::write(&link, b"unrelated").unwrap();
    assert!(install::install_link(&executable, &bin).is_err());
    assert!(install::uninstall_link(&executable, &bin).is_err());
    assert_eq!(fs::read(&link).unwrap(), b"unrelated");
    fs::remove_dir_all(root).unwrap();
}
