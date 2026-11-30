#[path = "../../src-tauri/src/cli/args.rs"]
mod args;

use args::{parse, Action};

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
