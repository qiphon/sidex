use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq)]
pub struct Target {
    pub path: PathBuf,
    pub is_directory: bool,
    pub line: Option<u32>,
    pub column: Option<u32>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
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
    let (path, line, column) = match args.as_slice() {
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
