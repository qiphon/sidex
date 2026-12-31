//! Resolve launchd's minimal PATH before the CLI receiver or Tauri starts.
use std::{
    env,
    ffi::OsStr,
    os::unix::ffi::OsStrExt,
    path::PathBuf,
    process::{Command, Stdio},
    sync::mpsc,
    time::Duration,
};

pub(super) fn prepare(from_cli: bool) {
    let inherited = env::var_os("PATH").unwrap_or_default();
    // Launch Services can also pass arguments to a detached desktop child.
    // A system-only PATH still needs the user's login shell in that case.
    if from_cli
        && env::split_paths(&inherited).any(|path| {
            path.is_absolute()
                && !matches!(
                    path.to_str(),
                    Some("/bin" | "/usr/bin" | "/sbin" | "/usr/sbin")
                )
        })
    {
        // Preserve the caller's active toolchain, including version managers.
        return;
    }
    let Some(mut paths) = crate::startup::managed("macos-shell-path", login_path) else {
        return;
    };
    // Keep any absolute tool directories contributed by the launching application.
    for path in env::split_paths(&inherited) {
        if path.is_absolute() && !paths.contains(&path) {
            paths.push(path);
        }
    }
    if let Ok(resolved) = env::join_paths(paths) {
        // The login worker has joined and no other application thread has started.
        env::set_var("PATH", resolved);
    }
}

fn login_path() -> Option<Vec<PathBuf>> {
    let shell = env::var_os("SHELL")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/zsh".into());
    let child = Command::new(shell)
        // Isolate PATH from any banners emitted by interactive startup scripts.
        .args(["-ilc", r#"/usr/bin/printf '\000%s\000' "$PATH""#])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let pid = child.id();
    let (tx, rx) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    let Ok(result) = rx.recv_timeout(Duration::from_secs(3)) else {
        let _ = Command::new("/bin/kill").arg(pid.to_string()).status();
        return None;
    };
    worker.join().ok()?;
    let output = result.ok()?;
    if !output.status.success() {
        return None;
    }
    let bytes = output.stdout.split(|&b| b == 0).nth(1)?;
    let paths: Vec<_> = env::split_paths(OsStr::from_bytes(bytes))
        .filter(|path| path.is_absolute())
        .collect();
    (!paths.is_empty()).then_some(paths)
}
