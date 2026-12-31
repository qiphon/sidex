#[path = "../../src-tauri/src/cli/args.rs"]
mod args;

use args::{parse, Action};

#[test]
fn paths_open_in_new_windows_without_changing_targeted_commands() {
    let cwd = std::env::current_dir().unwrap();
    for args in [
        &["."][..],
        &["./Cargo.toml"],
        &["--", "src-tauri"],
        &["-n"],
        &["--new-window", "Cargo.toml"],
    ] {
        assert!(parse(args, &cwd).unwrap().opens_new_window(), "{args:?}");
    }
    for args in [
        &[][..],
        &["--add", "."],
        &["-g", "Cargo.toml:2"],
        &["--goto", "Cargo.toml:2:4"],
        &["-r", "./Cargo.toml"],
        &["--reuse-window", "."],
    ] {
        assert!(!parse(args, &cwd).unwrap().opens_new_window(), "{args:?}");
    }
    assert!(parse(["--reuse-window"], &cwd).is_err());
    assert!(parse(["-r", "missing-file"], &cwd).is_err());
}

#[test]
fn parses_relative_folder_file_and_goto() {
    let cwd = std::env::current_dir().unwrap();
    let Action::Open(target) = parse(["."], &cwd).unwrap() else { panic!("expected open") };
    assert!(target.is_directory);
    assert_eq!(target.path, cwd.canonicalize().unwrap());
    let Action::Open(target) = parse(["-g", "Cargo.toml:20:5"], &cwd).unwrap() else { panic!("expected open") };
    assert!(!target.is_directory);
    assert_eq!(target.line, Some(20));
    assert_eq!(target.column, Some(5));
}

#[test]
fn handles_help_version_and_invalid_input() {
    let cwd = std::env::current_dir().unwrap();
    assert!(matches!(parse(["--help"], &cwd).unwrap(), Action::Help));
    assert!(matches!(parse(["--version"], &cwd).unwrap(), Action::Version));
    assert!(parse(["--unknown"], &cwd).is_err());
    assert!(parse(["-g", "Cargo.toml:0:1"], &cwd).is_err());
    assert!(parse(["-g", ".:1:1"], &cwd).is_err());
}

#[test]
fn requests_an_independent_window_with_optional_path() {
    let cwd = std::env::current_dir().unwrap();
    for flag in ["-n", "--new-window"] {
        assert_eq!(parse([flag], &cwd).unwrap(), Action::NewWindow(None));
        let Action::NewWindow(Some(target)) = parse([flag, "."], &cwd).unwrap() else {
            panic!("expected a new project window");
        };
        assert_eq!(target.path, cwd.canonicalize().unwrap());
        assert!(parse([flag, "missing-project-directory"], &cwd).is_err());
    }
}

#[test]
fn updated_binary_starts_locally_without_requesting_an_empty_workspace() {
    let cwd = std::env::current_dir().unwrap();
    let restart = parse(["--sidex-update-restart"], &cwd).unwrap();
    assert!(restart.opens_new_window());
    assert_ne!(restart, Action::NewWindow(None));
}
