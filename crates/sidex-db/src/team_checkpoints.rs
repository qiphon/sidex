//! Recovery records belong to the chat database, never extension-accessible
//! key/value storage. Only the session lock holder may load or replace one.
use crate::{chat_sessions::insert_message, ChatMessage, Database};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// The only part exposed during cross-window discovery.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryInfo {
    pub session: String,
    pub turn: String,
    pub ticket: String,
    title: String,
    root: String,
    cwd: String,
    updated_at: u64,
    models: Vec<String>,
    done: usize,
    total: usize,
    uncertain: bool,
    finalizing: bool,
}

fn directory(name: &str) -> Result<(PathBuf, String)> {
    let path = Path::new(name);
    ensure!(path.is_absolute(), "需要原项目的绝对路径");
    let path = path.canonicalize().context("原项目或工作树不存在")?;
    let meta = path.metadata()?;
    ensure!(meta.is_dir(), "原项目或工作树路径无效");
    #[cfg(unix)]
    let id = {
        use std::os::unix::fs::MetadataExt;
        // Device identifiers can change when a volume is remounted at boot.
        let volume = meta
            .created()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or_else(
                || meta.dev().to_string(),
                |birth| birth.as_nanos().to_string(),
            );
        format!("{volume}:{}", meta.ino())
    };
    #[cfg(windows)]
    let id = {
        use std::os::windows::fs::MetadataExt;
        meta.creation_time().to_string()
    };
    #[cfg(not(any(unix, windows)))]
    let id = String::new();
    Ok((path, id))
}

// Linked worktrees store paths relative to the file containing each link.
fn git_link(path: &Path, prefix: &str) -> Result<PathBuf> {
    let meta = path.symlink_metadata().context("原工作树链接已丢失")?;
    ensure!(meta.is_file() && meta.len() < 32768, "原工作树链接无效");
    let text = std::fs::read_to_string(path)?;
    let target = text
        .trim_end_matches(['\r', '\n'])
        .strip_prefix(prefix)
        .context("原工作树链接无效")?;
    ensure!(!target.is_empty(), "原工作树链接为空");
    Ok(path
        .parent()
        .context("工作树路径无效")?
        .join(target)
        .canonicalize()?)
}

fn common_git_dir(dir: &Path) -> Result<PathBuf> {
    let marker = dir
        .ancestors()
        .map(|p| p.join(".git"))
        .find(|p| p.exists())
        .context("找不到原 Git 仓库")?;
    let git = if marker.is_dir() {
        marker.canonicalize()?
    } else {
        git_link(&marker, "gitdir: ")?
    };
    let common = git.join("commondir");
    if common.exists() {
        git_link(&common, "")
    } else {
        Ok(git)
    }
}

fn validate(checkpoint: &Value) -> Result<(RecoveryInfo, String)> {
    ensure!(
        checkpoint["version"] == 1
            && checkpoint["messageId"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
            && checkpoint["effects"].is_array()
            && checkpoint
                .as_object()
                .is_some_and(|map| map.keys().all(|key| matches!(
                    key.as_str(),
                    "version" | "messageId" | "info" | "runtime" | "config" | "effects"
                ))),
        "协作恢复数据格式无效"
    );
    let info: RecoveryInfo = serde_json::from_value(checkpoint["info"].clone())?;
    let config = checkpoint["config"].as_object().context("缺少协作配置")?;
    ensure!(
        config.keys().all(|key| matches!(
            key.as_str(),
            "root"
                | "cwd"
                | "isolated"
                | "mode"
                | "permission"
                | "model"
                | "workerModel"
                | "reviewerModel"
                | "concurrency"
                | "budgetUSD"
        )),
        "协作配置不能包含连接凭据"
    );
    ensure!(
        !info.ticket.is_empty()
            && !info.turn.is_empty()
            && !info.session.is_empty()
            && checkpoint["runtime"].is_object()
            && config.get("root").and_then(Value::as_str) == Some(info.root.as_str())
            && config.get("cwd").and_then(Value::as_str) == Some(info.cwd.as_str()),
        "协作恢复记录无效"
    );
    let (root, project_id) = directory(&info.root)?;
    let (cwd, cwd_id) = directory(&info.cwd)?;
    if config
        .get("isolated")
        .and_then(Value::as_bool)
        .context("缺少工作树配置")?
    {
        let marker = cwd.join(".git");
        let linked = git_link(&marker, "gitdir: ")?;
        ensure!(
            cwd != root
                && git_link(&linked.join("commondir"), "")? == common_git_dir(&root)?
                && git_link(&linked.join("gitdir"), "")? == marker.canonicalize()?,
            "工作树与原项目不匹配"
        );
    } else {
        ensure!(info.root == info.cwd, "工作路径与原项目不匹配");
    }
    Ok((
        info,
        serde_json::to_string(&(root, project_id, cwd, cwd_id))?,
    ))
}

pub fn save(db: &Database, checkpoint: &Value) -> Result<()> {
    let (info, identity) = validate(checkpoint)?;
    let changed = db.conn().execute(
        "INSERT INTO team_checkpoints(session_id, turn, ticket, identity, info, data)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6
         FROM chat_sessions WHERE id = ?1 AND workspace = ?7
         ON CONFLICT(session_id) DO UPDATE SET
             ticket = excluded.ticket, info = excluded.info, data = excluded.data
         WHERE team_checkpoints.turn = excluded.turn AND team_checkpoints.identity = excluded.identity",
        params![info.session, info.turn, info.ticket, identity, serde_json::to_string(&info)?, serde_json::to_string(checkpoint)?, info.root]
    )?;
    ensure!(changed == 1, "原会话、任务或工作目录已改变");
    Ok(())
}

pub fn exists(db: &Database, session: &str) -> Result<bool> {
    Ok(db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM team_checkpoints WHERE session_id = ?)",
        [session],
        |row| row.get(0),
    )?)
}

pub fn list(db: &Database) -> Result<Vec<RecoveryInfo>> {
    let mut stmt = db.conn().prepare("SELECT info FROM team_checkpoints")?;
    let mut items: Vec<RecoveryInfo> = Vec::new();
    for row in stmt.query_map([], |row| row.get::<_, String>(0))? {
        // One corrupt record should not hide other recoverable conversations.
        if let Ok(info) = serde_json::from_str(&row?) {
            items.push(info);
        }
    }
    items.sort_by_key(|info| std::cmp::Reverse(info.updated_at));
    Ok(items)
}

pub fn load(db: &Database, session: &str, turn: &str, ticket: &str, root: &str) -> Result<Value> {
    let (data, identity): (String, String) = db
        .conn()
        .query_row(
            "SELECT c.data, c.identity FROM team_checkpoints c
         JOIN chat_sessions s ON c.session_id = s.id
         WHERE c.session_id = ?1 AND c.turn = ?2 AND c.ticket = ?3 AND s.workspace = ?4",
            params![session, turn, ticket, root],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .context("恢复记录已变更，请返回原项目刷新后重试")?;
    let checkpoint = serde_json::from_str(&data).context("协作恢复记录损坏")?;
    let (info, current) = validate(&checkpoint)?;
    ensure!(
        info.session == session
            && info.turn == turn
            && info.root == root
            && info.ticket == ticket
            && current == identity,
        "原项目或工作树已更换，请先核对工作目录"
    );
    Ok(checkpoint)
}

pub fn discard(db: &Database, session: &str, turn: &str, ticket: &str) -> Result<()> {
    let removed = db.conn().execute(
        "DELETE FROM team_checkpoints WHERE session_id = ? AND turn = ? AND ticket = ?",
        params![session, turn, ticket],
    )?;
    ensure!(removed == 1, "恢复记录已变更，请刷新后重试");
    Ok(())
}

/// Exactly one durable outcome: either recovery data, or the final reply.
pub fn finish(db: &Database, turn: &str, msg: &ChatMessage) -> Result<()> {
    ensure!(msg.role == "assistant", "协作汇总消息无效");
    let tx = db.conn().unchecked_transaction()?;
    let removed = tx.execute(
        // Retries share the same turn, but receive a new result id.
        "DELETE FROM team_checkpoints WHERE session_id = ?1 AND turn = ?2
         AND json_extract(data, '$.messageId') = ?3 AND json_extract(info, '$.finalizing') = 1",
        params![msg.session_id, turn, msg.id],
    )?;
    if removed == 1 {
        insert_message(&tx, msg)?;
    } else {
        // Acknowledgement may have been lost after a successful commit.
        let duplicate: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE id = ? AND session_id = ? AND role = 'assistant' AND content = ?)",
            params![msg.id, msg.session_id, msg.content], |row| row.get(0)
        )?;
        ensure!(duplicate, "当前协作记录已变更，无法写入汇总");
    }
    tx.commit()?;
    Ok(())
}
