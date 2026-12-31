#![cfg(unix)]
#[path = "../../src-tauri/src/cli/instance.rs"]
mod instance;

use std::sync::mpsc;

#[test]
fn second_launch_is_delivered_to_primary_without_starting_another_instance() {
    let root = std::env::temp_dir().join(format!("sidex-cli-ipc-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let (send, receive) = mpsc::channel();
    let primary = instance::claim_or_forward(&root, b"first").unwrap().map(|p| p.listen(move |message| send.send(message).is_ok()));
    assert!(primary.is_some());
    assert!(instance::claim_or_forward(&root, b"second").unwrap().is_none());
    assert_eq!(receive.recv_timeout(std::time::Duration::from_secs(3)).unwrap(), b"second");
    drop(primary);
    let replacement = instance::claim_or_forward(&root, b"third").unwrap().map(|p| p.listen(|_| true));
    assert!(replacement.is_some());
    drop(replacement);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn update_relaunch_takes_over_the_mailbox_without_forwarding_to_the_old_binary() {
    let root = std::env::temp_dir().join(format!("sidex-cli-update-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let (send, receive) = mpsc::channel();
    let original = instance::try_claim(&root).unwrap().unwrap().listen(move |message| send.send(message).is_ok());
    let exiting = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(150));
        drop(original);
    });
    let replacement = instance::claim_after_update(&root).unwrap().map(|p| p.listen(|_| true));
    exiting.join().unwrap();
    assert!(replacement.is_some());
    assert!(receive.try_recv().is_err());
    drop(replacement);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn requests_wait_in_the_mailbox_during_environment_setup() {
    let root = std::env::temp_dir().join(format!("sidex-cli-setup-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let owner = instance::try_claim(&root).unwrap().unwrap();
    let mailbox = root.join(".sidex-cli");
    let session = mailbox.join(std::fs::read_to_string(mailbox.join("active")).unwrap());
    let other = root.clone();
    let forward = std::thread::spawn(move || {
        assert!(instance::claim_or_forward(&other, b"two").unwrap().is_none());
    });
    for _ in 0..100 {
        if std::fs::read_dir(&session).unwrap().next().is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(std::fs::read_dir(session).unwrap().next().is_some());
    let (send, receive) = mpsc::channel();
    let guard = owner.listen(move |bytes| send.send(bytes).is_ok());
    forward.join().unwrap();
    assert_eq!(receive.recv_timeout(std::time::Duration::from_secs(1)).unwrap(), b"two");
    drop(guard);
    std::fs::remove_dir_all(root).unwrap();
}
