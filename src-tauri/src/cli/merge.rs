use std::{path::Path, process::Command};

/// The CLI order is current, incoming, base, result. Git expects the base second.
/// Never let Git write to the inputs or output. The user saves the editor draft.
pub fn draft(current: &Path, incoming: &Path, base: &Path) -> Result<String, String> {
    for path in [current, incoming, base] {
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        if bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
            return Err(format!("--merge requires UTF-8 text: {}", path.display()));
        }
    }
    let output = Command::new("git")
        .args([
            "merge-file",
            "--stdout",
            "--diff3",
            "-L",
            "Current",
            "-L",
            "Base",
            "-L",
            "Incoming",
            "--",
        ])
        .args([current, base, incoming])
        .output()
        .map_err(|e| format!("cannot start git merge-file: {e}"))?;
    // Positive exit codes through 127 are conflict counts, not errors.
    if !matches!(output.status.code(), Some(0..=127)) {
        return Err(format!(
            "git merge-file failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    String::from_utf8(output.stdout).map_err(|e| e.to_string())
}
