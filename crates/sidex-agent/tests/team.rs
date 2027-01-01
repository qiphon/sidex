use serde_json::json;
use sidex_agent::team::{execute, Request, Ticket};
use std::fs;

fn request(dir: &tempfile::TempDir, name: &str, path: &str) -> Request {
    serde_json::from_value(json!({
        "cwd": dir.path(), "name":name, "readOnly":false, "paths":["a.ts"],
        "arguments":{"path":path, "content":"new"}
    }))
    .unwrap()
}

#[test]
fn require_a_fresh_read_for_edits_and_preserve_user_changes() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("a.ts"), "old").unwrap();
    let ticket = Ticket::register("one").unwrap();
    let mut write = request(&dir, "write_file", "a.ts");
    assert!(execute(&ticket, &write).is_err());
    write.expected = execute(&ticket, &request(&dir, "read_file", "a.ts"))
        .unwrap()
        .version;
    assert!(write.expected.is_some());
    fs::write(dir.path().join("a.ts"), "user").unwrap();
    assert!(execute(&ticket, &write).is_err());
    assert_eq!(fs::read_to_string(dir.path().join("a.ts")).unwrap(), "user");
    write.expected = execute(&ticket, &request(&dir, "read_file", "a.ts"))
        .unwrap()
        .version;
    let result = execute(&ticket, &write).unwrap();
    assert!(result.version.is_some());
    assert_eq!(result.before.as_deref(), Some("user"));
    assert_eq!(fs::read_to_string(dir.path().join("a.ts")).unwrap(), "new");
}

#[test]
fn enforce_read_only_scopes_and_cancel_before_execution() {
    let dir = tempfile::tempdir().unwrap();
    let ticket = Ticket::register("two").unwrap();
    let mut write = request(&dir, "write_file", "a.ts");
    write.read_only = true;
    assert!(execute(&ticket, &write).is_err());
    for (name, path) in [
        ("write_file", "b.ts"),
        ("read_file", "../secret"),
        ("git_commit", "a.ts"),
        ("delete_file", "a.ts"),
    ] {
        assert!(execute(&ticket, &request(&dir, name, path)).is_err());
    }
    Ticket::cancel("two");
    assert!(execute(&ticket, &request(&dir, "write_file", "a.ts")).is_err());
    assert!(!dir.path().join("a.ts").exists());
}

#[cfg(unix)]
#[test]
fn refuse_link_escape_and_cancel_running_shell() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("file"), "private").unwrap();
    std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).unwrap();
    let ticket = Ticket::register("three").unwrap();
    assert!(execute(&ticket, &request(&dir, "read_file", "link/file")).is_err());
    let mut shell = request(&dir, "shell", ".");
    shell.arguments = serde_json::from_value(json!({"command":"sleep 12"})).unwrap();
    let start = std::time::Instant::now();
    let t = std::thread::spawn(move || execute(&ticket, &shell));
    std::thread::sleep(std::time::Duration::from_millis(140));
    Ticket::cancel("three");
    assert!(t.join().unwrap().is_err());
    assert!(start.elapsed().as_secs() < 4);
}

#[test]
fn oversized_edits_are_refused_before_mutation() {
    let dir = tempfile::tempdir().unwrap();
    let ticket = Ticket::register("oversize").unwrap();
    let mut req = request(&dir, "write_file", "a.ts");
    let path = dir.path().join("a.ts");
    req.arguments
        .insert("content".into(), json!("x".repeat(5 * 1024 * 1024 + 1)));
    assert!(execute(&ticket, &req).is_err());
    assert!(!path.exists());
    fs::write(&path, "aaa").unwrap();
    let mut edit = request(&dir, "edit_file", "a.ts");
    edit.expected = execute(&ticket, &request(&dir, "read_file", "a.ts"))
        .unwrap()
        .version;
    edit.arguments.insert("old_string".into(), json!("a"));
    edit.arguments
        .insert("new_string".into(), json!("x".repeat(2 * 1024 * 1024)));
    edit.arguments.insert("replace_all".into(), json!(true));
    assert!(execute(&ticket, &edit).is_err());
    assert_eq!(fs::read_to_string(path).unwrap(), "aaa");
}

#[cfg(unix)]
#[test]
fn errors_do_not_leak_command_output_into_task_summaries() {
    let dir = tempfile::tempdir().unwrap();
    let ticket = Ticket::register("errors").unwrap();
    let mut shell = request(&dir, "shell", "");
    shell
        .arguments
        .insert("command".into(), json!("echo private-output; exit 1"));
    let err = execute(&ticket, &shell).err().unwrap();
    assert!(!err.to_string().contains("private-output"));
}
