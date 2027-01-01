use super::{get_str, Args};
use crate::ToolContext;
use anyhow::{bail, Result};
use std::process::Command;

pub fn create_worktree(args: &Args, ctx: &ToolContext) -> Result<String> {
    if !is_git_repo(&ctx.cwd) {
        bail!("current directory is not inside a git repository");
    }

    let suffix = get_str(args, "branch");
    let id = short_id();
    let branch = if suffix.is_empty() {
        format!("sidex/wt-{id}")
    } else {
        format!("sidex/wt-{suffix}-{id}")
    };

    // Reserve our own private directory. Never let Git reuse an existing path.
    let wt_dir = std::env::temp_dir().join(format!("sidex-worktree-{id}"));
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&wt_dir)?;
    let wt_path = wt_dir.to_string_lossy().to_string();

    let output = Command::new("git")
        .args(["worktree", "add", "-b", &branch, "--", &wt_path, "HEAD"])
        .current_dir(&ctx.cwd)
        .output();
    if !matches!(&output, Ok(out) if out.status.success()) {
        // Only remove our own still-empty reservation on error.
        let _ = std::fs::remove_dir(&wt_dir);
    }
    let output = output?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    if !output.status.success() {
        bail!("git worktree add failed: {stderr}");
    }

    Ok(format!(
        "Worktree created.\n  branch: {branch}\n  path:   {wt_path}\n  source: {}\n{stdout}{stderr}",
        ctx.cwd
    ))
}

pub fn remove_worktree(args: &Args, ctx: &ToolContext) -> Result<String> {
    let path = get_str(args, "path");
    if path.is_empty() {
        bail!("path to the worktree is required");
    }

    let delete_branch = get_str(args, "delete_branch") == "true"
        || args
            .get("delete_branch")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

    let output = Command::new("git")
        .args(["worktree", "remove", "--force", path])
        .current_dir(&ctx.cwd)
        .output()?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    if !output.status.success() {
        bail!("git worktree remove failed: {stderr}");
    }

    let mut result = format!("Worktree removed: {path}\n{stdout}{stderr}");

    if delete_branch {
        let branch = get_str(args, "branch");
        if !branch.is_empty() {
            let br_out = Command::new("git")
                .args(["branch", "-D", branch])
                .current_dir(&ctx.cwd)
                .output()?;
            let br_stdout = String::from_utf8_lossy(&br_out.stdout);
            let br_stderr = String::from_utf8_lossy(&br_out.stderr);
            result.push_str(&format!("\n{br_stdout}{br_stderr}"));
        }
    }

    let _ = std::fs::remove_dir_all(path);

    Ok(result)
}

pub fn list_worktrees(_args: &Args, ctx: &ToolContext) -> Result<String> {
    if !is_git_repo(&ctx.cwd) {
        bail!("not inside a git repository");
    }

    let output = Command::new("git")
        .args(["worktree", "list"])
        .current_dir(&ctx.cwd)
        .output()?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = format!("{stdout}{stderr}");

    if combined.trim().is_empty() {
        Ok("(no worktrees)".into())
    } else {
        Ok(combined)
    }
}

fn is_git_repo(dir: &str) -> bool {
    Command::new("git")
        .args(["rev-parse", "--is-inside-work-tree"])
        .current_dir(dir)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim() == "true")
        .unwrap_or(false)
}

fn short_id() -> String {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::SystemTime;
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let ts = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
    format!("{ts:x}-{:x}-{sequence:x}", std::process::id())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::HashSet, fs};

    #[test]
    fn worktree_names_do_not_collide_in_parallel_turns() {
        let handles: Vec<_> = (0..8)
            .map(|_| std::thread::spawn(|| (0..128).map(|_| short_id()).collect::<Vec<_>>()))
            .collect();
        let ids: HashSet<_> = handles
            .into_iter()
            .flat_map(|h| h.join().unwrap())
            .collect();
        assert_eq!(ids.len(), 1024);
    }

    #[test]
    fn worktree_starts_at_head_and_preserves_local_edits() {
        let repo = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let output = Command::new("git")
                .current_dir(repo.path())
                .args([
                    "-c",
                    "user.name=SideX",
                    "-c",
                    "user.email=fixture@invalid.test",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{:?}", output.stderr);
            String::from_utf8(output.stdout).unwrap()
        };
        git(&["init", "-b", "main"]);
        fs::write(repo.path().join("test.txt"), "start").unwrap();
        git(&["add", "test.txt"]);
        git(&["commit", "-m", "test fixture"]);
        fs::write(repo.path().join("test.txt"), "unsaved").unwrap();

        let ctx = ToolContext {
            cwd: repo.path().display().to_string(),
            token: String::new(),
        };
        let message = create_worktree(&Args::new(), &ctx).unwrap();
        let path = message
            .lines()
            .find_map(|l| l.strip_prefix("  path:   "))
            .unwrap();
        assert_eq!(
            fs::read_to_string(std::path::Path::new(path).join("test.txt")).unwrap(),
            "start"
        );
        git(&["worktree", "remove", path]);
        assert_eq!(
            fs::read_to_string(repo.path().join("test.txt")).unwrap(),
            "unsaved"
        );
        assert_eq!(git(&["branch", "--show-current"]).trim(), "main");
    }
}
