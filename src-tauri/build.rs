use std::fs;
use std::path::Path;

fn main() {
    let scripts_src = Path::new("../src/vs/workbench/contrib/terminal/common/scripts");
    let scripts_dst = Path::new("shell-integration");

    if scripts_src.exists() {
        fs::create_dir_all(scripts_dst).expect("Failed to create shell-integration dir");

        let shell_files = [
            "shellIntegration-rc.zsh",
            "shellIntegration-env.zsh",
            "shellIntegration-profile.zsh",
            "shellIntegration-login.zsh",
            "shellIntegration-bash.sh",
            "shellIntegration.fish",
            "shellIntegration.ps1",
        ];

        for file in &shell_files {
            let src = scripts_src.join(file);
            let dst = scripts_dst.join(file);
            if src.exists() {
                let src_bytes =
                    fs::read(&src).unwrap_or_else(|e| panic!("Failed to read {file}: {e}"));
                let needs_copy = fs::read(&dst).map_or(true, |dst_bytes| dst_bytes != src_bytes);
                if needs_copy {
                    fs::write(&dst, &src_bytes)
                        .unwrap_or_else(|e| panic!("Failed to copy {file}: {e}"));
                }
                println!("cargo:rerun-if-changed={}", src.display());
            }
        }
    }

    let host = Path::new("extension-host");
    for entry in fs::read_dir(host).expect("extension-host directory missing") {
        let src = entry.expect("cannot read extension host file").path();
        if src.extension().and_then(|s| s.to_str()) != Some("cjs") {
            continue;
        }
        println!("cargo:rerun-if-changed={}", src.display());
        let bytes = fs::read(&src).expect("cannot read host script");
        for profile in ["debug", "release"] {
            let dir = Path::new("target").join(profile).join("extension-host");
            fs::create_dir_all(&dir).expect("cannot create extension-host directory");
            let dst = dir.join(src.file_name().unwrap());
            if fs::read(&dst).as_deref().ok() != Some(bytes.as_slice()) {
                fs::write(dst, &bytes).expect("cannot copy extension host script");
            }
        }
    }

    tauri_build::build();
}
