// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::{Command, Stdio};

const WINDOW_CHILD: &str = "--sidex-window-child";

fn spawn_window(target: Option<&sidex_lib::cli::args::Target>) -> std::io::Result<()> {
    let mut child = Command::new(std::env::current_exe()?);
    child.arg(WINDOW_CHILD).arg("--new-window");
    if let Some(target) = target {
        child.arg(&target.path);
    }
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

fn main() {
    use sidex_lib::cli::{self, args::Action};
    let cwd = match std::env::current_dir() {
        Ok(cwd) => cwd,
        Err(e) => {
            eprintln!("[SideX-CLI] {e}");
            std::process::exit(2);
        }
    };
    let mut args = std::env::args_os().skip(1).peekable();
    let window_child = args.next_if(|arg| arg == WINDOW_CHILD).is_some();
    let args = args
        .map(|arg| arg.into_string().map_err(|_| "arguments must be UTF-8"))
        .collect::<Result<Vec<_>, _>>();
    let action = args
        .map_err(str::to_owned)
        .and_then(|args| cli::args::parse(args, &cwd));
    let _instance = match action {
        Ok(Action::Help) => {
            println!("SideX\nUsage: sidex [PATH] | -n, --new-window [PATH] | --add DIRECTORY | -g FILE:LINE[:COLUMN] | --install-shell-command | --uninstall-shell-command | --help | --version");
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
        Ok(Action::NewWindow(target)) if !window_child => {
            if let Err(e) = spawn_window(target.as_ref()) {
                eprintln!("[SideX-CLI] Cannot start new window: {e}");
                std::process::exit(1);
            }
            return;
        }
        Ok(action) => match cli::start_or_forward(action) {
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

    sidex_lib::run();
}
