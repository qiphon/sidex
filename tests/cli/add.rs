#[path = "../../src-tauri/src/cli/args.rs"]
mod args;

use args::{parse, Action};

#[test]
fn add_resolves_existing_directory_only() {
    let cwd = std::env::current_dir().unwrap();
    for flag in ["--add", "-a"] {
        let Action::Add(target) = parse([flag, "."], &cwd).unwrap() else { panic!("expected add") };
        assert!(target.is_directory);
        assert_eq!(target.path, cwd.canonicalize().unwrap());
        assert!(parse([flag, "Cargo.toml"], &cwd).is_err());
        assert!(parse([flag], &cwd).is_err());
    }
}

#[test]
fn shell_command_management_is_available_without_starting_the_gui() {
    let cwd = std::env::current_dir().unwrap();
    assert_eq!(parse(["--install-shell-command"], &cwd).unwrap(), Action::InstallShellCommand);
    assert_eq!(parse(["--uninstall-shell-command"], &cwd).unwrap(), Action::UninstallShellCommand);
}
