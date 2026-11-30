#![cfg(unix)]
#[path = "../../src-tauri/src/cli/instance.rs"]
mod instance;

use std::sync::mpsc;

#[test]
fn second_launch_is_delivered_to_primary_without_starting_another_instance() {
    let root = std::env::temp_dir().join(format!("sidex-cli-ipc-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let (send, receive) = mpsc::channel();
    let primary = instance::start_or_forward(&root, b"first", move |message| { send.send(message).unwrap(); true }).unwrap();
    assert!(primary.is_some());
    assert!(instance::start_or_forward(&root, b"second", |_| false).unwrap().is_none());
    assert_eq!(receive.recv_timeout(std::time::Duration::from_secs(3)).unwrap(), b"second");
    drop(primary);
    let replacement = instance::start_or_forward(&root, b"third", |_| true).unwrap();
    assert!(replacement.is_some());
    drop(replacement);
    std::fs::remove_dir_all(root).unwrap();
}
