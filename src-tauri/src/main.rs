// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    ffi::OsStr,
    io::IsTerminal,
    path::Path,
    process::{Command, Stdio},
};

const DESKTOP_CHILD: &str = "--sidex-desktop-child";

fn spawn_desktop(args: &[String]) -> std::io::Result<()> {
    let executable = std::env::current_exe()?;
    // Tauri records the launch path before main and rejects macOS symlinks.
    // Start the child inside the real .app, preserving the shell's working directory.
    #[cfg(target_os = "macos")]
    let executable = executable.canonicalize()?;
    let mut child = Command::new(executable);
    child.arg(DESKTOP_CHILD).args(args);
    child
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: setsid is async-signal-safe and only runs in the forked child.
        #[allow(unsafe_code)]
        unsafe {
            child.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x00000008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
        child.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    child.spawn().map(|_| ())
}

fn launched_from_shell(executable: Option<&OsStr>) -> bool {
    // The installed command is a symlink. Also recognize a shell's bare argv[0]
    // so a launch with all three streams redirected still detaches.
    std::io::stdin().is_terminal()
        || std::io::stdout().is_terminal()
        || std::io::stderr().is_terminal()
        || executable.is_some_and(|executable| {
            executable == "sidex"
                || executable == "sidex.exe"
                || std::fs::symlink_metadata(Path::new(executable))
                    .is_ok_and(|metadata| metadata.is_symlink())
        })
}

fn main() {
    use sidex_lib::cli::{self, args::Action};
    let cwd = match std::env::current_dir() {
        Ok(cwd) => cwd,
        Err(e) => {
            eprintln!("[SideX-CLI] {e}");
            std::process::exit(2);
        }
    };
    let mut args = std::env::args_os().peekable();
    let executable = args.next();
    let desktop_child = args.next_if(|arg| arg == DESKTOP_CHILD).is_some();
    let args = args
        .map(|arg| arg.into_string().map_err(|_| "arguments must be UTF-8"))
        .collect::<Result<Vec<_>, _>>();
    let args = match args {
        Ok(args) => args,
        Err(e) => {
            eprintln!("[SideX-CLI] {e}");
            std::process::exit(2);
        }
    };
    let action = cli::args::parse(&args, &cwd);
    let _instance = match action {
        Ok(Action::Help) => {
            println!("SideX
Usage: sidex [PATH] | -n, --new-window [PATH] | -r, --reuse-window PATH | --add DIRECTORY | -g FILE:LINE[:COLUMN] | --install-shell-command | --uninstall-shell-command | --help | --version
Files and folders open in a new window by default.
Use --reuse-window to open a path in the running editor on macOS or Linux.");
            return;
        }
        Ok(Action::Version) => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            return;
        }
        Ok(Action::InstallShellCommand) => {
            match cli::install_shell_command() {
                Ok(path) => println!("Installed {path}. Ensure its parent directory is on PATH."),
                Err(e) => {
                    eprintln!("[SideX-CLI] {e}");
                    std::process::exit(1);
                }
            }
            return;
        }
        Ok(Action::UninstallShellCommand) => {
            match cli::uninstall_shell_command() {
                Ok(removed) => println!(
                    "{}",
                    if removed {
                        "SideX shell command removed"
                    } else {
                        "Not installed"
                    }
                ),
                Err(e) => {
                    eprintln!("[SideX-CLI] {e}");
                    std::process::exit(1);
                }
            }
            return;
        }
        Ok(_)
            if !desktop_child
                && (!args.is_empty() || launched_from_shell(executable.as_deref())) =>
        {
            if let Err(e) = spawn_desktop(&args) {
                eprintln!("[SideX-CLI] Cannot start SideX: {e}");
                std::process::exit(1);
            }
            return;
        }
        Ok(action) => match cli::start_or_forward(action, desktop_child) {
            Ok(Some(instance)) => instance,
            Ok(None) => {
                println!("[SideX-CLI] Request forwarded to running SideX");
                return;
            }
            Err(e) => {
                eprintln!("[SideX-CLI] {e}");
                std::process::exit(1);
            }
        },
        Err(e) => {
            eprintln!("[SideX-CLI] {e}");
            std::process::exit(2);
        }
    };
    #[cfg(target_os = "linux")]
    {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    sidex_lib::run_with_startup_focus(desktop_child);
}
