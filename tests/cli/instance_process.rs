#![cfg(unix)]
#[path = "../../src-tauri/src/cli/instance.rs"]
mod instance;

use std::{path::PathBuf, process::Command, sync::mpsc, time::Duration};

#[test]
fn child_opens_own_window() {
    let Some(home) = std::env::var_os("SIDEX_TEST_CLI_HOME") else {
        return;
    };
    assert!(instance::try_claim(&PathBuf::from(home))
        .unwrap()
        .is_none());
}

#[test]
fn opening_another_window_leaves_the_first_window_available_for_handoff() {
    let home = std::env::temp_dir().join(format!("sidex-cli-windows-{}", std::process::id()));
    std::fs::create_dir(&home).unwrap();
    let (tx, rx) = mpsc::channel();
    let guard = instance::try_claim(&home)
        .unwrap()
        .unwrap()
        .listen(move |bytes| tx.send(bytes).is_ok());
    for case in ["child_opens_own_window", "child_forwards"] {
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", case])
            .env("SIDEX_TEST_CLI_HOME", &home)
            .status()
            .unwrap();
        assert!(status.success());
    }
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(3)).unwrap(),
        b"add project with spaces"
    );
    assert!(rx.try_recv().is_err());
    drop(guard);
    std::fs::remove_dir_all(home).unwrap();
}

#[test]
fn child_forwards() {
    let Some(home) = std::env::var_os("SIDEX_TEST_CLI_HOME") else { return; };
    assert!(instance::claim_or_forward(&PathBuf::from(home), b"add project with spaces").unwrap().is_none());
}

#[test]
fn cli_handoff_works_between_distinct_processes() {
    let home = std::env::temp_dir().join(format!("sidex-cli-process-{}", std::process::id()));
    std::fs::create_dir(&home).unwrap();
    let (tx, rx) = mpsc::channel();
    let guard = instance::claim_or_forward(&home, b"first").unwrap().unwrap().listen(move |bytes| tx.send(bytes).is_ok());
    let status = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "child_forwards"])
        .env("SIDEX_TEST_CLI_HOME", &home)
        .status().unwrap();
    assert!(status.success());
    assert_eq!(rx.recv_timeout(Duration::from_secs(3)).unwrap(), b"add project with spaces");
    drop(guard);
    std::fs::remove_dir_all(home).unwrap();
}
