//! Repository detection and metadata.

use std::path::{Path, PathBuf};

use crate::cmd::{git_command, run_git};
use crate::error::GitResult;
use log::{debug, info, warn};

/// Walk up from `path` to find the `.git` directory, returning the repo root.
pub fn find_repo_root(path: &Path) -> Option<PathBuf> {
    let mut current = if path.is_file() {
        path.parent()?.to_path_buf()
    } else {
        path.to_path_buf()
    };

    loop {
        if current.join(".git").exists() {
            return Some(current);
        }
        if !current.pop() {
            return None;
        }
    }
}

/// Check whether `path` is inside a git working tree.
pub fn is_git_repo(path: &Path) -> bool {
    git_command()
        .current_dir(path)
        .args(["rev-parse", "--is-inside-work-tree"])
        .output()
        .is_ok_and(|o| o.status.success())
}

/// A merge remains pending even if its resolved index is identical to HEAD.
pub fn merge_in_progress(repo: &Path) -> bool {
    let git_dir = repo.join(".git");
    if git_dir.is_dir() {
        return git_dir.join("MERGE_HEAD").is_file();
    }
    // Linked worktrees keep MERGE_HEAD in their own administrative directory.
    run_git(repo, &["rev-parse", "--git-path", "MERGE_HEAD"])
        .is_ok_and(|path| repo.join(path.trim_end()).is_file())
}

/// Discover repository roots within the given workspace and depth.
/// The workspace itself is depth zero; a discovered repository ends that
/// branch of the traversal. Do not follow directory symlinks or descend into
/// common dependency/generated directories.
pub fn find_git_repos(path: &Path, max_depth: usize) -> Vec<PathBuf> {
    scan_repos(path, max_depth, false)
}

/// Return the same repository as the first sorted full-discovery result
/// without walking sibling subtrees after the first match.
pub fn find_first_git_repo(path: &Path, max_depth: usize) -> Option<PathBuf> {
    scan_repos(path, max_depth, true).pop()
}

fn scan_repos(path: &Path, max_depth: usize, first_only: bool) -> Vec<PathBuf> {
    info!(
        "Searching for git repositories in {} with max depth: {max_depth}",
        path.display()
    );
    let mut repos = Vec::new();
    if !path.is_dir() {
        return repos;
    }
    let mut pending = vec![(path.to_path_buf(), 0usize)];
    while let Some((directory, depth)) = pending.pop() {
        // A linked Git worktree has a .git file rather than a directory.
        if directory.join(".git").exists() {
            debug!("Found git repository at {}", directory.display());
            repos.push(directory);
            if first_only {
                break;
            }
            continue;
        }
        if depth >= max_depth {
            continue;
        }
        let entries = match std::fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(e) => {
                warn!(
                    "Failed to open directory {} for scanning: {e}",
                    directory.display()
                );
                continue;
            }
        };
        let children = pending.len();
        for entry in entries.flatten() {
            if matches!(
                entry.file_name().to_str(),
                Some(".git" | "node_modules" | "target")
            ) {
                continue;
            }
            // file_type does not follow directory symlinks.
            if entry
                .file_type()
                .is_ok_and(|kind| kind.is_dir() && !kind.is_symlink())
            {
                pending.push((entry.path(), depth + 1));
            }
        }
        if first_only {
            // Path ordering compares components. Visit the smallest child
            // first (the stack pops from the end), then its descendants.
            pending[children..].sort_unstable_by(|a, b| b.0.cmp(&a.0));
        }
    }
    repos.sort();
    info!("Scan complete. Found {} git repositories.", repos.len());
    repos
}

/// The name of the current branch (e.g. `"main"`).
pub fn current_branch(repo_root: &Path) -> GitResult<String> {
    let output = run_git(repo_root, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    Ok(output.trim().to_string())
}

/// List remote names (e.g. `["origin"]`).
pub fn remotes(repo_root: &Path) -> GitResult<Vec<String>> {
    let output = run_git(repo_root, &["remote"])?;
    Ok(output
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn init_repo() -> TempDir {
        let tmp = TempDir::new().unwrap();
        std::process::Command::new("git")
            .current_dir(tmp.path())
            .args(["init", "-b", "main"])
            .output()
            .unwrap();
        std::process::Command::new("git")
            .current_dir(tmp.path())
            .args(["config", "user.email", "test@test.com"])
            .output()
            .unwrap();
        std::process::Command::new("git")
            .current_dir(tmp.path())
            .args(["config", "user.name", "Test"])
            .output()
            .unwrap();
        tmp
    }

    #[test]
    fn find_repo_root_works() {
        let tmp = init_repo();
        let sub = tmp.path().join("sub/deep");
        fs::create_dir_all(&sub).unwrap();
        let found = find_repo_root(&sub).unwrap();
        let expected = tmp.path().canonicalize().unwrap();
        let actual = found.canonicalize().unwrap();
        assert_eq!(actual, expected);
    }

    #[test]
    fn is_git_repo_works() {
        let tmp = init_repo();
        assert!(is_git_repo(tmp.path()));

        let not_git = TempDir::new().unwrap();
        assert!(!is_git_repo(not_git.path()));
    }

    #[test]
    fn current_branch_works() {
        let tmp = init_repo();
        // Need at least one commit for HEAD to exist.
        fs::write(tmp.path().join("f.txt"), "x").unwrap();
        std::process::Command::new("git")
            .current_dir(tmp.path())
            .args(["add", "."])
            .output()
            .unwrap();
        std::process::Command::new("git")
            .current_dir(tmp.path())
            .args(["commit", "-m", "init"])
            .output()
            .unwrap();

        let branch = current_branch(tmp.path()).unwrap();
        assert_eq!(branch, "main");
    }
}
