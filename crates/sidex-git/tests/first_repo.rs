use sidex_git::repo::{find_first_git_repo, find_git_repos};
use std::{fs, path::Path};
use tempfile::TempDir;

fn compare(root: &Path) {
    for depth in 0..=5 {
        assert_eq!(
            find_first_git_repo(root, depth),
            find_git_repos(root, depth).into_iter().next(),
            "SCM selection must match full discovery at depth {depth}"
        );
    }
}

#[test]
fn first_match_uses_component_order_and_keeps_nested_worktrees_and_submodules() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    compare(root);
    // Lexical order of the full path string differs from Path component order.
    for name in [
        "z",
        "a-build",
        "build",
        "target/skipped",
        "node_modules/library",
    ] {
        fs::create_dir_all(root.join(name).join(".git")).unwrap();
    }
    compare(root);
    let linked = root.join("a/深层/worktree");
    fs::create_dir_all(&linked).unwrap();
    fs::write(linked.join(".git"), "gitdir: ../worktrees/example\n").unwrap();
    assert_eq!(find_first_git_repo(root, 5), Some(linked));
    compare(root);
    let submodule = root.join("a/module");
    fs::create_dir_all(&submodule).unwrap();
    fs::write(submodule.join(".git"), "gitdir: ../.git/modules/module\n").unwrap();
    assert_eq!(find_first_git_repo(root, 5), Some(submodule));
    compare(root);
    fs::create_dir(root.join(".git")).unwrap();
    compare(root);
}

#[cfg(unix)]
#[test]
fn first_match_never_traverses_directory_links() {
    let dir = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    fs::create_dir(outside.path().join(".git")).unwrap();
    std::os::unix::fs::symlink(outside.path(), dir.path().join("a")).unwrap();
    assert_eq!(find_first_git_repo(dir.path(), 5), None);
}
