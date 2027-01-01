use sidex_db::{ChatMessage, ChatSession, Database};
use tempfile::tempdir;

fn create(db: &Database, root: &str) -> anyhow::Result<()> {
    sidex_db::create_session(
        db,
        &ChatSession {
            id: "session".into(),
            title: "Review".into(),
            created_at: 1,
            updated_at: 1,
            model: "test/model".into(),
            mode: "agent".into(),
            workspace: root.into(),
            message_count: 0,
            pinned: false,
            archived: false,
        },
    )?;
    sidex_db::save_message(
        db,
        &ChatMessage {
            id: "user".into(),
            session_id: "session".into(),
            role: "user".into(),
            content: "initial request".into(),
            tool_calls: None,
            tool_call_id: None,
            created_at: 1,
        },
    )
}

#[test]
fn clean_install_can_create_and_reopen_a_team_conversation() -> anyhow::Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("state.db");
    create(&Database::open(&path)?, "/root")?;
    let db = Database::open(&path)?;
    let messages = sidex_db::load_messages(&db, "session")?;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].content, "initial request");
    assert_eq!(
        sidex_db::list_sessions(&db, "/root", 10)?[0].message_count,
        1
    );
    Ok(())
}

#[test]
fn v4_migration_preserves_existing_chat_data_and_creates_checkpoints() -> anyhow::Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("state.db");
    let conn = rusqlite::Connection::open(&path)?;
    conn.execute_batch(
        "CREATE TABLE chat_sessions(
             id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER,
             model TEXT, mode TEXT, workspace TEXT, message_count INTEGER,
             pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0);
         INSERT INTO chat_sessions VALUES('old', 'preserved', 1, 1, '', '', '/root', 0, 1, 0);
         PRAGMA user_version = 4;",
    )?;
    drop(conn);
    let db = Database::open(&path)?;
    assert_eq!(
        sidex_db::list_sessions(&db, "/root", 10)?[0].title,
        "preserved"
    );
    db.conn().prepare("SELECT * FROM team_checkpoints")?;
    create(&db, "/root")?;
    assert_eq!(sidex_db::list_sessions(&db, "/root", 10)?.len(), 2);
    Ok(())
}

#[test]
fn parallel_state_open_preserves_sessions_and_handles_interrupted_migration() -> anyhow::Result<()>
{
    let dir = tempdir()?;
    let path = dir.path().join("state.db");
    let before = Database::open_private(&path)?;
    create(&before, "/root")?;
    before.conn().execute_batch("PRAGMA user_version=4;")?;
    drop(before);
    std::thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| {
                let db = Database::open_private(&path).unwrap();
                assert_eq!(sidex_db::load_messages(&db, "session").unwrap().len(), 1);
            });
        }
    });
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(path.metadata()?.permissions().mode() & 0o077, 0);
    }
    Ok(())
}

use serde_json::{json, Value};
use sidex_db::team_checkpoints as cp;

fn checkpoint(root: &str, cwd: &str, ticket: &str) -> Value {
    json!({
        "info": {
            "session": "session", "turn": "turn", "ticket": ticket,
            "title": "Review", "root": root, "cwd": cwd, "updatedAt": 123,
            "models": ["a"], "done": 1, "total": 4, "uncertain": false, "finalizing": false
        },
        "config": { "root": root, "cwd": cwd, "isolated": cwd != root, "model": "a" },
        "version": 1,
        "messageId": "answer",
        "effects": [],
        "runtime": { "handoff": "private" }
    })
}

#[test]
fn recovery_is_project_bound_and_discards_only_an_exact_ticket() -> anyhow::Result<()> {
    let dir = tempdir()?;
    let root = dir.path().to_str().unwrap();
    let path = dir.path().join("state.db");
    let db = Database::open_private(&path)?;
    create(&db, root)?;
    let mut old = checkpoint(root, root, "ticket1");
    old["config"]["url"] = json!("ws://secret");
    assert!(cp::save(&db, &old).is_err());
    let mut unsafe_data = checkpoint(root, root, "ticket");
    unsafe_data["token"] = json!("private token");
    assert!(cp::save(&db, &unsafe_data).is_err());
    assert!(cp::save(&db, &checkpoint("/different", "/different", "ticket1")).is_err());
    cp::save(&db, &checkpoint(root, root, "ticket1"))?;
    let snapshot = checkpoint(root, root, "ticket2");
    cp::save(&db, &snapshot)?;
    let mut other = snapshot.clone();
    other["info"]["turn"] = json!("other");
    assert!(cp::save(&db, &other).is_err());
    drop(db);

    let db = Database::open_private(&path)?;
    let list = cp::list(&db)?;
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].ticket, "ticket2");
    assert!(!serde_json::to_string(&list)?.contains("private"));
    assert!(cp::load(&db, "session", "turn", "ticket1", root).is_err());
    assert!(cp::load(&db, "session", "turn", "ticket2", "/wrong").is_err());
    assert!(cp::discard(&db, "session", "turn", "ticket1").is_err());
    assert_eq!(cp::load(&db, "session", "turn", "ticket2", root)?, snapshot);
    cp::discard(&db, "session", "turn", "ticket2")?;
    assert!(cp::list(&db)?.is_empty());
    assert_eq!(sidex_db::load_messages(&db, "session")?.len(), 1);
    Ok(())
}

#[test]
fn result_and_checkpoint_commit_together_even_after_sql_failure_or_lost_ack() -> anyhow::Result<()>
{
    let dir = tempdir()?;
    let path = dir.path().join("state.db");
    let root = dir.path().to_str().unwrap();
    let db = Database::open_private(&path)?;
    create(&db, root)?;
    let mut finalizing = checkpoint(root, root, "ticket1");
    finalizing["info"]["finalizing"] = json!(true);
    cp::save(&db, &finalizing)?;
    let result = ChatMessage {
        id: "answer".into(),
        session_id: "session".into(),
        role: "assistant".into(),
        content: "summary".into(),
        tool_calls: None,
        tool_call_id: None,
        created_at: 2,
    };
    assert!(sidex_db::save_message(&db, &result).is_err());
    assert!(sidex_db::delete_session(&db, "session").is_err());
    assert!(cp::finish(&db, "stale", &result).is_err());
    db.conn().execute_batch("CREATE TRIGGER no_update BEFORE UPDATE ON chat_sessions BEGIN SELECT RAISE(ABORT, 'interrupted'); END;")?;
    assert!(cp::finish(&db, "turn", &result).is_err());
    drop(db);

    let db = Database::open_private(&path)?;
    assert!(cp::exists(&db, "session")?);
    assert_eq!(sidex_db::load_messages(&db, "session")?.len(), 1);
    db.conn().execute_batch("DROP TRIGGER no_update;")?;
    cp::finish(&db, "turn", &result)?;
    cp::finish(&db, "turn", &result)?;
    assert!(!cp::exists(&db, "session")?);
    assert_eq!(sidex_db::load_messages(&db, "session")?.len(), 2);
    assert_eq!(sidex_db::list_sessions(&db, root, 10)?[0].message_count, 2);
    Ok(())
}

#[test]
fn replaced_directory_or_missing_original_worktree_cannot_resume() -> anyhow::Result<()> {
    let dir = tempdir()?;
    let path = dir.path();
    let db = Database::open_private(&path.join("state.db"))?;
    let project = path.join("project");
    let worktree = path.join("isolated");
    let git_dir = project.join(".git/worktrees/isolated");
    std::fs::create_dir_all(&git_dir)?;
    std::fs::create_dir_all(&worktree)?;
    let root = project.to_str().unwrap();
    let cwd = worktree.to_str().unwrap();
    create(&db, root)?;
    let snapshot = checkpoint(root, cwd, "ticket");
    assert!(cp::save(&db, &snapshot).is_err());
    std::fs::write(
        worktree.join(".git"),
        format!("gitdir: {}\n", git_dir.display()),
    )?;
    std::fs::write(git_dir.join("commondir"), "../..\n")?;
    std::fs::write(
        git_dir.join("gitdir"),
        format!("{}\n", worktree.join(".git").display()),
    )?;
    cp::save(&db, &snapshot)?;
    assert_eq!(cp::load(&db, "session", "turn", "ticket", root)?, snapshot);
    std::fs::rename(&worktree, path.join("moved"))?;
    assert!(cp::load(&db, "session", "turn", "ticket", root).is_err());
    std::fs::create_dir(&worktree)?;
    std::fs::write(
        worktree.join(".git"),
        format!("gitdir: {}\n", git_dir.display()),
    )?;
    assert!(cp::load(&db, "session", "turn", "ticket", root).is_err());
    Ok(())
}

#[test]
fn upgrading_a_v4_database_keeps_the_old_window_frame_and_can_read_layout() -> anyhow::Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("state.db");
    rusqlite::Connection::open(&path)?.execute_batch(
        "CREATE TABLE window_state (id INTEGER PRIMARY KEY, x INTEGER, y INTEGER,
          width INTEGER, height INTEGER, is_maximized INTEGER, active_editor TEXT);
         INSERT INTO window_state VALUES(1, 30, 20, 800, 600, 0, 'hello.rs');
         PRAGMA user_version = 4;",
    )?;
    let db = Database::open_private(&path)?;
    let frame = sidex_db::load_window_state(&db)?.unwrap();
    assert_eq!(frame.width, 800);
    assert_eq!(frame.active_editor.as_deref(), Some("hello.rs"));
    assert!((frame.sidebar_width - 260.0).abs() < f64::EPSILON);
    Ok(())
}

#[test]
fn concurrent_first_launch_can_initialize_the_same_empty_database() -> anyhow::Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("new.db");
    let start = std::sync::Barrier::new(6);
    std::thread::scope(|s| {
        for _ in 0..6 {
            s.spawn(|| {
                start.wait();
                Database::open_private(&path).unwrap();
            });
        }
    });
    let db = Database::open_private(&path)?;
    create(&db, "/root")?;
    Ok(())
}

#[test]
fn a_delayed_completion_cannot_consume_a_retry_for_the_same_turn() -> anyhow::Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("state.db");
    let root = dir.path().to_str().unwrap();
    let db = Database::open_private(&path)?;
    create(&db, root)?;
    let mut retry = checkpoint(root, root, "ticket2");
    retry["messageId"] = json!("retry");
    retry["info"]["finalizing"] = json!(true);
    cp::save(&db, &retry)?;
    let result = ChatMessage {
        id: "stale".into(),
        session_id: "session".into(),
        role: "assistant".into(),
        content: "late reply".into(),
        tool_calls: None,
        tool_call_id: None,
        created_at: 2,
    };
    assert!(cp::finish(&db, "turn", &result).is_err());
    assert_eq!(cp::load(&db, "session", "turn", "ticket2", root)?, retry);
    Ok(())
}

#[test]
fn a_committed_checkpoint_survives_abrupt_process_exit_without_sqlite_shutdown(
) -> anyhow::Result<()> {
    const CHILD: &str = "SIDEX_TEST_RECOVERY_DATABASE";
    if let Ok(root) = std::env::var(CHILD) {
        let db = Database::open_private(&std::path::Path::new(&root).join("state.db"))?;
        create(&db, &root)?;
        cp::save(&db, &checkpoint(&root, &root, "latest"))?;
        // Deliberately bypass connection Drop. Recovery must read committed
        // WAL entries even if the last editor could not shut SQLite down.
        std::process::exit(23);
    }
    let dir = tempdir()?;
    let root = dir.path().to_str().unwrap();
    let child = std::process::Command::new(std::env::current_exe()?)
        .args([
            "--exact",
            "a_committed_checkpoint_survives_abrupt_process_exit_without_sqlite_shutdown",
        ])
        .env(CHILD, root)
        .output()?;
    assert_eq!(child.status.code(), Some(23));
    let db = Database::open_private(&dir.path().join("state.db"))?;
    assert_eq!(
        cp::load(&db, "session", "turn", "latest", root)?,
        checkpoint(root, root, "latest")
    );
    Ok(())
}
