//! Git status — parse `git status --porcelain=v2`.

use std::path::Path;

use serde::Serialize;

use crate::cmd::run_git;
use crate::error::GitResult;

/// High-level status of a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum FileStatus {
    Modified,
    Added,
    Deleted,
    Renamed,
    Untracked,
    Ignored,
    Conflicted,
    Copied,
}

/// One changed side of a path. A partial stage produces two entries.
#[derive(Debug, Clone, Serialize)]
pub struct StatusEntry {
    pub path: String,
    pub status: FileStatus,
    pub staged: bool,
    pub head_oid: Option<String>,
    pub index_oid: Option<String>,
}

/// Read NUL-delimited porcelain v2 so Git emits literal paths regardless of core.quotePath.
pub fn get_status(repo_root: &Path) -> GitResult<Vec<StatusEntry>> {
    let output = run_git(repo_root, &["status", "--porcelain=v2", "-z", "-uall"])?;
    let mut records = output.split_terminator('\0');
    let mut entries = Vec::new();

    while let Some(record) = records.next() {
        let entry = match record.as_bytes().first() {
            // 1 XY sub mH mI mW hH hI path
            // 2 XY sub mH mI mW hH hI X### path NUL origPath NUL
            Some(kind @ (b'1' | b'2')) => {
                let rename_or_copy = *kind == b'2';
                // The source path is a separate field, even if it looks like a status record.
                if rename_or_copy && records.next().is_none() {
                    break;
                }
                append_tracked_entries(record, if rename_or_copy { 10 } else { 9 }, &mut entries);
                continue;
            }
            // u XY sub m1 m2 m3 mW h1 h2 h3 path
            Some(b'u') => record.splitn(11, ' ').nth(10).map(|path| StatusEntry {
                path: path.to_owned(),
                status: FileStatus::Conflicted,
                staged: false,
                head_oid: None,
                index_oid: None,
            }),
            Some(b'?' | b'!') => record.split_once(' ').map(|(kind, path)| StatusEntry {
                path: path.to_owned(),
                status: if kind == "?" {
                    FileStatus::Untracked
                } else {
                    FileStatus::Ignored
                },
                staged: false,
                head_oid: None,
                index_oid: None,
            }),
            _ => None,
        };
        if let Some(entry) = entry {
            entries.push(entry);
        }
    }

    Ok(entries)
}

fn append_tracked_entries(record: &str, field_count: usize, entries: &mut Vec<StatusEntry>) {
    // Limit splitting to the header so spaces in the final path are preserved.
    let parts: Vec<_> = record.splitn(field_count, ' ').collect();
    if parts.len() != field_count {
        return;
    }
    let &[index, worktree] = parts[1].as_bytes() else {
        return;
    };
    // X compares HEAD to the index, Y compares the index to the working tree.
    for (staged, code) in [(true, index), (false, worktree)] {
        if code != b'.' {
            entries.push(StatusEntry {
                path: parts[field_count - 1].to_owned(),
                status: char_to_status(code),
                staged,
                head_oid: staged.then(|| parts[6].to_owned()),
                index_oid: Some(parts[7].to_owned()),
            });
        }
    }
}

fn char_to_status(c: u8) -> FileStatus {
    match c {
        b'A' => FileStatus::Added,
        b'D' => FileStatus::Deleted,
        b'R' => FileStatus::Renamed,
        b'C' => FileStatus::Copied,
        _ => FileStatus::Modified,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::{get_diff, get_diff_staged};
    use crate::{commit, merge, stage, unstage};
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
    fn chinese_status_paths_round_trip_through_index_and_diff() {
        let tmp = init_repo();
        let repo = tmp.path();
        run_git(repo, &["config", "core.quotePath", "true"]).unwrap();
        let name = "docs/live-family/【技术方案】中文 #1.md";
        fs::create_dir_all(repo.join("docs/live-family")).unwrap();
        fs::write(repo.join(name), "before\n").unwrap();

        let [untracked] = &get_status(repo).unwrap()[..] else {
            panic!("expected one untracked file");
        };
        assert_eq!(untracked.path, name);
        stage(repo, &[Path::new(&untracked.path)]).unwrap();
        let added = &get_status(repo).unwrap()[0];
        assert_eq!(added.path, name);
        assert!(added.staged);
        commit(repo, "initial").unwrap();

        fs::write(repo.join(name), "after\n").unwrap();
        let changed = &get_status(repo).unwrap()[0];
        assert_eq!(changed.path, name);
        assert!(!changed.staged);
        let path = Path::new(&changed.path);
        assert!(get_diff(repo, path).unwrap().contains("+after"));
        stage(repo, &[path]).unwrap();
        let staged = &get_status(repo).unwrap()[0];
        assert!(staged.staged);
        let path = Path::new(&staged.path);
        assert!(get_diff_staged(repo, path).unwrap().contains("+after"));
        unstage(repo, &[path]).unwrap();
        assert!(!get_status(repo).unwrap()[0].staged);
    }

    #[test]
    fn staging_then_editing_reports_both_sides_until_restaged() {
        let tmp = init_repo();
        let repo = tmp.path();
        let path = Path::new("说明 文档.txt");
        fs::write(repo.join(path), "base\n").unwrap();
        stage(repo, &[path]).unwrap();
        commit(repo, "base").unwrap();
        fs::write(repo.join(path), "index\n").unwrap();
        stage(repo, &[path]).unwrap();
        fs::write(repo.join(path), "worktree\n").unwrap();

        let entries = get_status(repo).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries[0].staged && !entries[1].staged);
        for entry in &entries {
            assert_eq!(Path::new(&entry.path), path);
            assert_eq!(entry.status, FileStatus::Modified);
        }
        let blob = |oid: &Option<String>| {
            run_git(repo, &["cat-file", "blob", oid.as_deref().unwrap()]).unwrap()
        };
        assert_eq!(blob(&entries[0].head_oid), "base\n");
        assert_eq!(blob(&entries[0].index_oid), "index\n");
        assert_eq!(entries[0].index_oid, entries[1].index_oid);
        assert!(get_diff_staged(repo, path).unwrap().contains("+index"));
        assert!(get_diff(repo, path).unwrap().contains("-index\n+worktree"));

        stage(repo, &[path]).unwrap();
        let entries = get_status(repo).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(entries[0].staged);
        unstage(repo, &[path]).unwrap();
        let entries = get_status(repo).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(!entries[0].staged);
    }

    #[test]
    fn staged_snapshots_preserve_non_utf8_bytes() {
        let tmp = init_repo();
        let repo = tmp.path();
        let file = Path::new("mixed.bin");
        let original = [0, 255, 1];
        let staged = [0, 254, 2];
        fs::write(repo.join(file), original).unwrap();
        stage(repo, &[file]).unwrap();
        commit(repo, "initial binary").unwrap();
        fs::write(repo.join(file), staged).unwrap();
        stage(repo, &[file]).unwrap();
        fs::write(repo.join(file), [0, 253, 3]).unwrap();

        let entries = get_status(repo).unwrap();
        let read = |oid: &Option<String>| {
            crate::operations::show_blob(repo, oid.as_deref().unwrap()).unwrap()
        };
        assert_eq!(read(&entries[0].head_oid), original);
        assert_eq!(read(&entries[1].index_oid), staged);
        assert!(crate::operations::show_blob(repo, "HEAD:mixed.bin").is_err());
    }

    #[test]
    fn staged_addition_can_be_modified_or_deleted_in_the_worktree() {
        let tmp = init_repo();
        let repo = tmp.path();
        let name = "new file.txt";
        fs::write(repo.join(name), "index").unwrap();
        stage(repo, &[Path::new(name)]).unwrap();
        fs::write(repo.join(name), "edit").unwrap();
        for expected in [FileStatus::Modified, FileStatus::Deleted] {
            if expected == FileStatus::Deleted {
                fs::remove_file(repo.join(name)).unwrap();
            }
            let entries = get_status(repo).unwrap();
            assert_eq!(entries.len(), 2);
            assert!(entries.iter().all(|e| e.path == name));
            assert!(entries[0].staged && !entries[1].staged);
            assert_eq!(entries[0].status, FileStatus::Added);
            assert_eq!(entries[1].status, expected);
        }
    }

    #[test]
    fn rename_uses_destination_and_consumes_record_like_source() {
        let tmp = init_repo();
        let repo = tmp.path();
        run_git(repo, &["config", "status.renames", "true"]).unwrap();
        let old = "! 旧文件.txt";
        let new = "文档/ 新文件.txt";
        fs::write(repo.join(old), "content").unwrap();
        stage(repo, &[Path::new(old)]).unwrap();
        commit(repo, "initial").unwrap();
        fs::create_dir(repo.join("文档")).unwrap();
        run_git(repo, &["mv", old, new]).unwrap();
        let entries = get_status(repo).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, new);
        assert_eq!(entries[0].status, FileStatus::Renamed);
        assert!(entries[0].staged);

        fs::write(repo.join(new), "edited after rename").unwrap();
        let entries = get_status(repo).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|e| e.path == new));
        assert_eq!(entries[0].status, FileStatus::Renamed);
        assert_eq!(entries[1].status, FileStatus::Modified);
        assert!(entries[0].staged && !entries[1].staged);
    }

    #[test]
    fn copy_uses_destination_without_duplicating_the_source() {
        let tmp = init_repo();
        let repo = tmp.path();
        run_git(repo, &["config", "status.renames", "copies"]).unwrap();
        fs::write(repo.join("原件"), "original\n").unwrap();
        stage(repo, &[Path::new("原件")]).unwrap();
        commit(repo, "initial").unwrap();
        fs::copy(repo.join("原件"), repo.join("副本")).unwrap();
        fs::write(repo.join("原件"), "original\nedit\n").unwrap();
        stage(repo, &[Path::new("原件"), Path::new("副本")]).unwrap();
        let entries = get_status(repo).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries
            .iter()
            .any(|e| e.status == FileStatus::Copied && e.path == "副本"));
    }

    #[cfg(unix)]
    #[test]
    fn literal_escapes_and_whitespace_are_part_of_the_filename() {
        let tmp = init_repo();
        let name = " \"中文\\343\"\t换行\n .txt ";
        fs::write(tmp.path().join(name), "content").unwrap();
        stage(tmp.path(), &[Path::new(name)]).unwrap();
        let entries = get_status(tmp.path()).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, name);
    }

    #[test]
    fn merge_and_status_return_the_same_unquoted_conflict_path() {
        let tmp = init_repo();
        let repo = tmp.path();
        let name = "合并 冲突.txt";
        let edit = |text: &str| {
            fs::write(repo.join(name), text).unwrap();
            stage(repo, &[Path::new(name)]).unwrap();
            commit(repo, text).unwrap();
        };
        edit("base");
        run_git(repo, &["checkout", "-b", "topic"]).unwrap();
        edit("topic");
        run_git(repo, &["checkout", "main"]).unwrap();
        edit("main");
        let result = merge(repo, "topic").unwrap();
        assert!(!result.success);
        assert_eq!(result.conflicts, [name]);
        let entries = get_status(repo).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, name);
        assert_eq!(entries[0].status, FileStatus::Conflicted);
    }

    #[test]
    fn untracked_files_detected() {
        let tmp = init_repo();
        fs::write(tmp.path().join("new.txt"), "hello").unwrap();

        let entries = get_status(tmp.path()).unwrap();
        assert!(!entries.is_empty());
        assert!(entries
            .iter()
            .any(|e| e.path == "new.txt" && e.status == FileStatus::Untracked));
    }

    #[test]
    fn staged_files_detected() {
        let tmp = init_repo();
        fs::write(tmp.path().join("a.txt"), "a").unwrap();
        std::process::Command::new("git")
            .current_dir(tmp.path())
            .args(["add", "a.txt"])
            .output()
            .unwrap();

        let entries = get_status(tmp.path()).unwrap();
        let entry = entries.iter().find(|e| e.path == "a.txt").unwrap();
        assert!(entry.staged);
        assert_eq!(entry.status, FileStatus::Added);
    }
}
