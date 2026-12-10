// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    use sidex_lib::cli::{self, args::Action};
    let cwd = match std::env::current_dir() {
        Ok(cwd) => cwd,
        Err(e) => {
            eprintln!("[SideX-CLI] {e}");
            std::process::exit(2);
        }
    };
    let args = std::env::args_os()
        .skip(1)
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
