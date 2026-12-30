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
    process.stdout.write = process.stderr.write.bind(process.stderr);
    globalThis.console = new Console(process.stderr);
    await import(pathToFileURL(process.argv[1]).href);
"#;

fn resolve_config(root: &Path, file: &Path, value: &str) -> Result<PathBuf, String> {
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
#[serde(rename_all = "camelCase")]
pub struct FormatError {
    pub message: String,
    pub config_path: Option<PathBuf>,
}

impl From<String> for FormatError {
    fn from(message: String) -> Self {
        Self {
            message,
            config_path: None,
        }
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
        return Err("Expected an absolute file path in the Oxfmt workspace"
            .to_string()
            .into());
    }
    let explicit = config_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|value| resolve_config(root, file, value))
        .transpose()?;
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
        Err(message) => Err(FormatError {
            message,
            config_path,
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
) -> Result<String, String> {
    let mut command = Command::new(bun);
    command
        .current_dir(root)
        .args(["--no-install", "--eval", RUN_CLI])
        .arg(cli)
        .arg("--stdin-filepath")
        .arg(file)
        .arg("--threads=1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    if let Some(config) = config_path {
        if !config.is_file() {
            return Err(format!(
                "Oxfmt configuration not found at {}",
                config.display()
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
    let mut stdin = child.stdin.take().ok_or("Oxfmt stdin unavailable")?;
    // Drain output concurrently, including errors emitted before the CLI reads stdin.
    let (sent, output) = timeout(Duration::from_secs(15), async {
        let send = async move { stdin.write_all(text.as_bytes()).await };
        tokio::join!(send, child.wait_with_output())
    })
    .await
    .map_err(|_| "Oxfmt timed out after 15 seconds")?;
    let output = output.map_err(|e| e.to_string())?;
    if !output.status.success() {
        let error = String::from_utf8_lossy(&output.stderr);
        return Err(if error.trim().is_empty() {
            format!("Oxfmt exited with {}", output.status)
        } else {
            error.trim().to_owned()
        });
    }
    sent.map_err(|e| format!("Cannot send document to Oxfmt: {e}"))?;
    let formatted = String::from_utf8(output.stdout).map_err(|e| e.to_string())?;
    if formatted.trim().is_empty() && !text.trim().is_empty() {
        return Err("Oxfmt returned an empty document".into());
    }
    Ok(formatted)
}
