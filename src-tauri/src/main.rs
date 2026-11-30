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
    match action {
        Ok(Action::Help) => {
            println!("SideX\nUsage: sidex [PATH] | -g FILE:LINE[:COLUMN] | --help | --version");
            return;
        }
        Ok(Action::Version) => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            return;
        }
        Ok(Action::Open(target)) => cli::set_initial_target(target),
        Ok(Action::Start) => {}
        Err(e) => {
            eprintln!("[SideX-CLI] {e}");
            std::process::exit(2);
        }
    }
    #[cfg(target_os = "linux")]
    {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    sidex_lib::run();
}
