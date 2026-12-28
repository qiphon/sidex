use sidex_git::find_git_repos;
use std::{fs, path::Path};
use tempfile::TempDir;

fn repo(path: &Path) {
    fs::create_dir_all(path.join(".git")).unwrap();
}

#[test]
fn detects_workspace_root_before_nested_repositories() {
    let root = TempDir::new().unwrap();
    repo(root.path());
    repo(&root.path().join("nested"));
    assert_eq!(find_git_repos(root.path(), 0), vec![root.path()]);
    assert_eq!(find_git_repos(root.path(), 5), vec![root.path()]);
}

#[test]
fn depth_is_relative_to_workspace_and_results_are_sorted() {
    let root = TempDir::new().unwrap();
    let a = root.path().join("a");
    let b = root.path().join("b");
    let deep = root.path().join("group/c");
    repo(&b);
    repo(&a);
    repo(&deep);
    assert_eq!(
        find_git_repos(root.path(), 0),
        Vec::<std::path::PathBuf>::new()
    );
    assert_eq!(find_git_repos(root.path(), 1), vec![a.clone(), b.clone()]);
    assert_eq!(find_git_repos(root.path(), 2), vec![a, b, deep]);
}

#[test]
fn detects_git_worktree_marker_and_skips_dependency_directories() {
    let root = TempDir::new().unwrap();
    let worktree = root.path().join("worktree");
    fs::create_dir_all(&worktree).unwrap();
    fs::write(
        worktree.join(".git"),
        "gitdir: /example/worktrees/worktree\n",
    )
    .unwrap();
    repo(&root.path().join("node_modules/dependency"));
    repo(&root.path().join("target/generated"));
    assert_eq!(find_git_repos(root.path(), 5), vec![worktree]);
}

#[cfg(unix)]
#[test]
fn does_not_follow_directory_symlinks_outside_workspace() {
    use std::os::unix::fs::symlink;
    let root = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    repo(outside.path());
    symlink(outside.path(), root.path().join("external")).unwrap();
    symlink(root.path(), root.path().join("cycle")).unwrap();
    assert_eq!(
        find_git_repos(root.path(), 5),
        Vec::<std::path::PathBuf>::new()
    );
}
