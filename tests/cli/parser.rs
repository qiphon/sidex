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

#[test]
fn editor_launch_options_are_composable_and_preserve_the_order_of_inputs() {
    use args::EditorMode;
    let cwd = std::env::current_dir().unwrap();
    for flags in [
        &["--wait", "--reuse-window", "--diff", "Cargo.toml", "README.md"][..],
        &["-d", "Cargo.toml", "README.md", "-r", "-w"],
    ] {
        let action = parse(flags, &cwd).unwrap();
        assert!(!action.opens_new_window());
        let Action::Editor(edit) = action else { panic!("expected diff") };
        assert!(edit.wait);
        assert_eq!(edit.mode, EditorMode::Diff);
        assert!(edit.targets[1].path.ends_with("README.md"));
    }
    let merge = parse(["-n", "-w", "-m", "Cargo.toml", "README.md", "AGENTS.md", "new output.txt"], &cwd).unwrap();
    assert!(merge.opens_new_window());
    let Action::Editor(edit) = merge else { panic!("expected merge") };
    assert_eq!(edit.mode, EditorMode::Merge);
    assert_eq!(edit.targets.len(), 4);
    assert!(edit.targets[3].path.ends_with("new output.txt"));
    let Action::Editor(edit) = parse(["--profile", "My JS", "-w", "-g", "Cargo.toml:3:4"], &cwd).unwrap() else { panic!() };
    assert_eq!(edit.profile.as_deref(), Some("My JS"));
    assert_eq!(edit.targets[0].column, Some(4));
    for bad in [
        &["--diff", "Cargo.toml"][..], &["--diff", ".", "README.md"], &["-r", "-n", "-w", "Cargo.toml"],
        &["-m", "Cargo.toml", "README.md", "AGENTS.md"], &["--profile", ""], &["--wait", "--bogus"],
        &["-m", "Cargo.toml", "README.md", "AGENTS.md", "."],
    ] { assert!(parse(bad, &cwd).is_err(), "{bad:?}"); }
    assert!(matches!(parse(["--list-extensions", "--show-versions"], &cwd), Ok(Action::Extensions(_))));
    assert!(matches!(parse(["--install-extension", "demo.sample"], &cwd), Ok(Action::Extensions(_))));
    assert!(parse(["--uninstall-extension", "../demo"], &cwd).is_err());
}

#[path = "../../src-tauri/src/cli/wait.rs"]
mod wait;

#[test]
fn wait_receiver_reports_independent_success_and_failure_and_crash() {
    let a = wait::Ticket::create().unwrap();
    let b = wait::Ticket::create().unwrap();
    let c = wait::Ticket::create().unwrap();
    let first = wait::Receiver::claim(a.id()).unwrap();
    let second = wait::Receiver::claim(b.id()).unwrap();
    assert!(wait::Receiver::claim(b.id()).is_err());
    assert!(wait::Receiver::claim("../untrusted").is_err());
    assert!(a.result().unwrap().is_none());
    second.finish(false).unwrap();
    assert_eq!(b.result().unwrap(), Some(false));
    assert!(a.result().unwrap().is_none());
    first.finish(true).unwrap();
    assert_eq!(a.result().unwrap(), Some(true));
    drop(wait::Receiver::claim(c.id()).unwrap());
    assert_eq!(c.result().unwrap(), Some(false));
}

#[path = "../../src-tauri/src/cli/merge.rs"]
mod merge;

#[test]
fn three_way_draft_uses_base_and_never_touches_result() {
    let dir = std::env::temp_dir().join(format!("sidex-cli-merge-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let files = ["ours", "theirs", "base", "result"].map(|name| dir.join(name));
    for (file, text) in files.iter().zip(["a\nours\nc\n", "a\ntheirs\nc\n", "a\nbase\nc\n", "a\nours\nc\n"]) {
        std::fs::write(file, text).unwrap();
    }
    let draft = merge::draft(&files[0], &files[1], &files[2]).unwrap();
    assert!(draft.contains("<<<<<<< Current\nours\n||||||| Base\nbase\n=======\ntheirs\n>>>>>>> Incoming"));
    assert_eq!(std::fs::read_to_string(&files[3]).unwrap(), "a\nours\nc\n");
    std::fs::write(&files[1], b"\x00binary").unwrap();
    assert!(merge::draft(&files[0], &files[1], &files[2]).is_err());
    std::fs::remove_dir_all(dir).unwrap();
}
