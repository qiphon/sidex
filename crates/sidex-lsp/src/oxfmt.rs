//! Format the current buffer via the desktop Oxfmt CLI. The source file is never a write target.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

// Oxfmt writes the formatted buffer from its native binding. Keep any JS/TS
// config logging off that channel. Paths and document text never enter this script.
const RUN_CLI: &str = r#"
    import { Console } from "node:console";
    import { pathToFileURL } from "node:url";
    const [workspace] = process.argv.splice(2, 1);
    process.chdir(workspace);
    process.stdout.write = process.stderr.write.bind(process.stderr);
    globalThis.console = new Console(process.stderr);
    await import(pathToFileURL(process.argv[1]).href);
"#;

fn resolve_config(root: &Path, file: &Path, value: &str) -> Result<PathBuf, String> {
    if value.starts_with("file:") {
        return url::Url::parse(value)
            .ok()
            .filter(|uri| {
                uri.host_str().is_none() && uri.query().is_none() && uri.fragment().is_none()
            })
            .and_then(|uri| uri.to_file_path().ok())
            .ok_or_else(|| "Expected a local file URI for the Oxfmt configuration".to_owned());
    }
    let path = Path::new(value);
    for prefix in ["~", "${userHome}"] {
        if let Ok(rest) = path.strip_prefix(prefix) {
            return std::env::home_dir()
                .map(|home| home.join(rest))
                .ok_or_else(|| format!("Cannot resolve home directory for {value}"));
        }
    }
    if let Ok(rest) = path.strip_prefix("${fileDirname}") {
        return Ok(file.parent().unwrap_or(root).join(rest));
    }
    Ok(root.join(path.strip_prefix("${workspaceFolder}").unwrap_or(path)))
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormattedDocument {
    pub formatted: String,
    pub config_path: Option<PathBuf>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum FormatFailure {
    InvalidWorkspace,
    InvalidConfigPath,
    ConfigNotFound,
    RuntimeUnavailable,
    FormatterFailed,
    Timeout,
    Io,
    InvalidOutput,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatError {
    pub message: String,
    pub config_path: Option<PathBuf>,
    pub reason: FormatFailure,
}

impl FormatError {
    fn new(reason: FormatFailure, message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            config_path: None,
            reason,
        }
    }
}

// Tauri resolves the bundled Bun runtime and CLI before calling format_document.
impl From<String> for FormatError {
    fn from(message: String) -> Self {
        Self::new(FormatFailure::RuntimeUnavailable, message)
    }
}

impl From<std::io::Error> for FormatError {
    fn from(error: std::io::Error) -> Self {
        Self::new(FormatFailure::Io, error.to_string())
    }
}

// Mirror Oxfmt's stdin search for diagnostics only. Passing a discovered file
// as --config would change how Oxfmt handles nested configs and ignores.
fn discover_config(start: &Path) -> Option<PathBuf> {
    start.ancestors().find_map(|dir| {
        [
            ".oxfmtrc.json",
            ".oxfmtrc.jsonc",
            "oxfmt.config.ts",
            "oxfmt.config.mts",
        ]
        .into_iter()
        .map(|name| dir.join(name))
        .find(|path| path.is_file())
    })
}

pub async fn format_document(
    bun: &str,
    cli: &Path,
    root: &Path,
    file: &Path,
    text: &str,
    config_path: Option<&str>,
    disable_nested_config: bool,
) -> Result<FormattedDocument, FormatError> {
    if !root.is_absolute() || !file.is_absolute() || !file.starts_with(root) {
        return Err(FormatError::new(
            FormatFailure::InvalidWorkspace,
            "Expected an absolute file path in the Oxfmt workspace",
        ));
    }
    let explicit = config_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|value| resolve_config(root, file, value))
        .transpose()
        .map_err(|message| FormatError::new(FormatFailure::InvalidConfigPath, message))?;
    let config_path = explicit.clone().or_else(|| {
        discover_config(if disable_nested_config {
            root
        } else {
            file.parent().unwrap_or(root)
        })
    });
    match run_cli(
        bun,
        cli,
        root,
        file,
        text,
        explicit.as_deref(),
        disable_nested_config,
    )
    .await
    {
        Ok(formatted) => Ok(FormattedDocument {
            formatted,
            config_path,
        }),
        Err(error) => Err(FormatError {
            config_path,
            ..error
        }),
    }
}

async fn run_cli(
    bun: &str,
    cli: &Path,
    root: &Path,
    file: &Path,
    text: &str,
    config_path: Option<&Path>,
    disable_nested_config: bool,
) -> Result<String, FormatError> {
    // Start Bun outside the project: bunfig.toml preloads run before RUN_CLI
    // and can even prepend text to the formatted document. Restore the project
    // cwd inside the wrapper so Oxfmt still resolves config and ignores there.
    let cli = std::path::absolute(cli)?;
    let mut command = Command::new(bun);
    command
        .current_dir(
            cli.parent()
                .ok_or_else(|| "Invalid Oxfmt CLI path".to_string())?,
        )
        .env_remove("VP_VERSION") // The standalone CLI must not use Vite Plus config mode.
        .args(["--no-install", "--no-env-file", "--eval", RUN_CLI])
        .arg(&cli)
        .arg(root)
        .arg("--stdin-filepath")
        .arg(file)
        .arg("--threads=1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Diagnostics may include source excerpts or output from a project script.
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    if let Some(config) = config_path {
        if !config.is_file() {
            return Err(FormatError::new(
                FormatFailure::ConfigNotFound,
                format!("Oxfmt configuration not found at {}", config.display()),
            ));
        }
        command.arg("--config").arg(config);
    }
    if disable_nested_config {
        command.arg("--disable-nested-config");
    }

    let mut child = command
        .spawn()
        .map_err(|e| format!("Cannot start Oxfmt: {e}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| FormatError::new(FormatFailure::Io, "Oxfmt stdin unavailable"))?;
    // Drain stdout while sending the document in case either pipe fills.
    let (sent, output) = timeout(Duration::from_secs(15), async {
        let send = async move { stdin.write_all(text.as_bytes()).await };
        tokio::join!(send, child.wait_with_output())
    })
    .await
    .map_err(|_| FormatError::new(FormatFailure::Timeout, "Oxfmt timed out after 15 seconds"))?;
    let output = output?;
    if !output.status.success() {
        return Err(FormatError::new(
            FormatFailure::FormatterFailed,
            format!(
                "Oxfmt exited with {}. Check the configuration and document syntax.",
                output.status
            ),
        ));
    }
    sent?;
    let formatted = String::from_utf8(output.stdout)
        .map_err(|_| FormatError::new(FormatFailure::InvalidOutput, "Oxfmt output is not UTF-8"))?;
    if formatted.trim().is_empty() && !text.trim().is_empty() {
        return Err(FormatError::new(
            FormatFailure::InvalidOutput,
            "Oxfmt returned an empty document",
        ));
    }
    Ok(formatted)
}
