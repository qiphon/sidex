#![cfg(unix)]
#[path = "../../src-tauri/src/cli/instance.rs"]
mod instance;

use std::{path::PathBuf, process::Command, sync::mpsc, time::Duration};

#[test]
fn child_forwards() {
    let Some(home) = std::env::var_os("SIDEX_TEST_CLI_HOME") else { return; };
    assert!(instance::start_or_forward(&PathBuf::from(home), b"add project with spaces", |_| false).unwrap().is_none());
}

#[test]
fn cli_handoff_works_between_distinct_processes() {
    let home = std::env::temp_dir().join(format!("sidex-cli-process-{}", std::process::id()));
    std::fs::create_dir(&home).unwrap();
    let (tx, rx) = mpsc::channel();
    let guard = instance::start_or_forward(&home, b"first", move |bytes| tx.send(bytes).is_ok()).unwrap().unwrap();
    let status = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "child_forwards"])
        .env("SIDEX_TEST_CLI_HOME", &home)
        .status().unwrap();
    assert!(status.success());
    assert_eq!(rx.recv_timeout(Duration::from_secs(3)).unwrap(), b"add project with spaces");
    drop(guard);
    std::fs::remove_dir_all(home).unwrap();
}
