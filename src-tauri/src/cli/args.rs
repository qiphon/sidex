use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq)]
pub struct Target {
    pub path: PathBuf,
    pub is_directory: bool,
    pub line: Option<u32>,
    pub column: Option<u32>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum EditorMode {
    Open,
    Diff,
    Merge,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Editor {
    pub mode: EditorMode,
    pub targets: Vec<Target>,
    pub wait: bool,
    pub profile: Option<String>,
    pub new_window: bool,
    pub reuse: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ExtensionAction {
    List(bool),
    Install(String),
    Uninstall(String),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    Editor(Editor),
    Extensions(ExtensionAction),
    Start,
    UpdateRestart,
    NewWindow(Option<Target>),
    Help,
    Version,
    Open(Target),
    ReuseWindow(Target),
    Add(Target),
    InstallShellCommand,
    UninstallShellCommand,
}

impl Action {
    pub fn opens_new_window(&self) -> bool {
        if let Self::Editor(edit) = self {
            return !edit.reuse;
        }
        // --goto also produces Open, but targets the running editor.
        matches!(
            self,
            Self::UpdateRestart | Self::NewWindow(_) | Self::Open(Target { line: None, .. })
        )
    }
}

pub fn parse<I, S>(args: I, cwd: &Path) -> Result<Action, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let args: Vec<String> = args.into_iter().map(|s| s.as_ref().to_owned()).collect();
    match args.as_slice() {
        [flag] if flag == "--list-extensions" => {
            return Ok(Action::Extensions(ExtensionAction::List(false)))
        }
        [flag, versions] if flag == "--list-extensions" && versions == "--show-versions" => {
            return Ok(Action::Extensions(ExtensionAction::List(true)))
        }
        [flag, value] if flag == "--install-extension" || flag == "--uninstall-extension" => {
            if flag == "--install-extension" && value.to_ascii_lowercase().ends_with(".vsix") {
                let path = cwd.join(value);
                if !path.is_file() {
                    return Err("VSIX file not found".into());
                }
                return Ok(Action::Extensions(ExtensionAction::Install(
                    path.to_str().ok_or("invalid VSIX path")?.to_owned(),
                )));
            }
            let Some((publisher, name)) = value.split_once('.') else {
                return Err("expected publisher.name".into());
            };
            if [publisher, name].iter().any(|part| {
                part.is_empty()
                    || !part
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            }) {
                return Err("invalid extension id".into());
            }
            return Ok(Action::Extensions(if flag == "--install-extension" {
                ExtensionAction::Install(value.to_ascii_lowercase())
            } else {
                ExtensionAction::Uninstall(value.to_ascii_lowercase())
            }));
        }
        _ => {}
    }
    if args.iter().take_while(|a| *a != "--").any(|arg| {
        matches!(
            arg.as_str(),
            "-w" | "--wait" | "-m" | "--merge" | "-d" | "--diff" | "--profile"
        )
    }) {
        return parse_editor(&args, cwd);
    }
    parse_simple(&args, cwd)
}

fn parse_editor(args: &[String], cwd: &Path) -> Result<Action, String> {
    let mut params = args.iter();
    let mut mode = EditorMode::Open;
    let (mut wait, mut new_window, mut reuse, mut goto) = (false, false, false, false);
    let mut profile = None;
    let mut paths = Vec::new();
    while let Some(arg) = params.next() {
        match arg.as_str() {
            "--" => {
                paths.extend(params);
                break;
            }
            "-w" | "--wait" => wait = true,
            "-n" | "--new-window" => new_window = true,
            "-r" | "--reuse-window" => reuse = true,
            "-g" | "--goto" => goto = true,
            "-d" | "--diff" if mode == EditorMode::Open => mode = EditorMode::Diff,
            "-m" | "--merge" if mode == EditorMode::Open => mode = EditorMode::Merge,
            "--profile" if profile.is_none() => {
                let name = params
                    .next()
                    .filter(|n| !n.trim().is_empty() && !n.starts_with('-'))
                    .ok_or("expected profile name")?;
                profile = Some(name.clone());
            }
            flag if flag.starts_with('-') => return Err(format!("unsupported option {flag}")),
            _ => paths.push(arg),
        }
    }
    if (reuse && (new_window || profile.is_some())) || (goto && mode != EditorMode::Open) {
        return Err("conflicting launch options".into());
    }
    match mode {
        EditorMode::Diff if paths.len() != 2 => return Err("--diff requires LEFT RIGHT".into()),
        EditorMode::Merge if paths.len() != 4 => {
            return Err("--merge requires CURRENT INCOMING BASE RESULT".into())
        }
        EditorMode::Open if paths.len() > 1 || (paths.is_empty() && (goto || reuse)) => {
            return Err("expected one target".into())
        }
        _ => {}
    }
    let mut targets = Vec::new();
    for (index, path) in paths.iter().enumerate() {
        if mode == EditorMode::Merge && index == 3 && !cwd.join(path).exists() {
            let output = cwd.join(path);
            if !output.parent().is_some_and(Path::is_dir) || output.is_symlink() {
                return Err("invalid output path".into());
            }
            targets.push(Target {
                path: output,
                is_directory: false,
                line: None,
                column: None,
            });
            continue;
        }
        let flag = if goto { "--goto" } else { "--" };
        let Action::Open(target) = parse_simple(&[flag.into(), (*path).clone()], cwd)? else {
            unreachable!()
        };
        if target.is_directory && mode != EditorMode::Open {
            return Err("diff and merge require files".into());
        }
        targets.push(target);
    }
    reuse |= goto && !new_window && profile.is_none();
    Ok(Action::Editor(Editor {
        mode,
        wait,
        targets,
        profile,
        new_window,
        reuse,
    }))
}

fn parse_simple(args: &[String], cwd: &Path) -> Result<Action, String> {
    let (path, line, column) = match args {
        [] => return Ok(Action::Start),
        [flag] if flag == "--sidex-update-restart" => return Ok(Action::UpdateRestart),
        [flag] if flag == "--help" || flag == "-h" => return Ok(Action::Help),
        [flag] if flag == "--version" || flag == "-v" => return Ok(Action::Version),
        [flag] if flag == "--install-shell-command" => return Ok(Action::InstallShellCommand),
        [flag] if flag == "--uninstall-shell-command" => return Ok(Action::UninstallShellCommand),
        [flag] if flag == "-n" || flag == "--new-window" => return Ok(Action::NewWindow(None)),
        [flag, path] if flag == "-n" || flag == "--new-window" => (path.as_str(), None, None),
        [flag, path] if flag == "-r" || flag == "--reuse-window" => (path.as_str(), None, None),
        [flag, path] if flag == "--add" || flag == "-a" => (path.as_str(), None, None),
        [path] if !path.starts_with('-') => (path.as_str(), None, None),
        [flag, path] if flag == "--" => (path.as_str(), None, None),
        [flag, spec] if flag == "-g" || flag == "--goto" => {
            let (prefix, last) = spec.rsplit_once(':').ok_or("expected FILE:LINE[:COLUMN]")?;
            let parse_number = |s: &str| {
                s.parse::<u32>()
                    .ok()
                    .filter(|n| *n > 0)
                    .ok_or("line and column must be positive integers")
            };
            if let Some((file, candidate)) = prefix.rsplit_once(':') {
                if let Ok(line) = parse_number(candidate) {
                    (file, Some(line), Some(parse_number(last)?))
                } else {
                    (prefix, Some(parse_number(last)?), Some(1))
                }
            } else {
                (prefix, Some(parse_number(last)?), Some(1))
            }
        }
        _ => return Err("unsupported arguments; see --help".into()),
    };
    if path.is_empty() {
        return Err("empty path".into());
    }
    // Windows canonicalize can return a verbatim path, which is not a file URI.
    #[cfg(windows)]
    let path = std::path::absolute(cwd.join(path)).map_err(|e| format!("cannot open path: {e}"))?;
    #[cfg(not(windows))]
    let path = cwd
        .join(path)
        .canonicalize()
        .map_err(|e| format!("cannot open path: {e}"))?;
    let is_directory = path.is_dir();
    if !is_directory && !path.is_file() {
        return Err("not a file or directory".into());
    }
    if is_directory && line.is_some() {
        return Err("--goto requires a file".into());
    }
    let target = Target {
        path,
        is_directory,
        line,
        column,
    };
    match args.first().map(String::as_str) {
        Some("--add" | "-a") if !target.is_directory => Err("--add requires a directory".into()),
        Some("--add" | "-a") => Ok(Action::Add(target)),
        Some("--new-window" | "-n") => Ok(Action::NewWindow(Some(target))),
        Some("--reuse-window" | "-r") => Ok(Action::ReuseWindow(target)),
        _ => Ok(Action::Open(target)),
    }
}
