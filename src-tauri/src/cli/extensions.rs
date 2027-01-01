use super::args::ExtensionAction;
use sidex_extensions::{installer, manifest, paths::user_extensions_dir};
use std::path::Path;

pub fn run(action: ExtensionAction) -> Result<(), String> {
    let dir = user_extensions_dir();
    match action {
        ExtensionAction::List(versions) => {
            let mut installed = Vec::new();
            for entry in std::fs::read_dir(&dir)
                .map_err(|e| e.to_string())?
                .flatten()
            {
                let path = entry.path();
                if let Ok(ext) = manifest::read_node_manifest(&path)
                    .or_else(|_| manifest::read_wasm_manifest(&path))
                {
                    let mut id = ext.canonical_id();
                    if versions {
                        id.push('@');
                        id.push_str(&ext.version);
                    }
                    installed.push(id);
                }
            }
            installed.sort_unstable();
            installed.dedup();
            for extension in installed {
                println!("{extension}");
            }
        }
        ExtensionAction::Install(source) => {
            let manifest = if Path::new(&source).is_absolute() {
                installer::install_from_vsix(Path::new(&source), &dir)
            } else {
                tokio::runtime::Runtime::new()
                    .map_err(|e| e.to_string())?
                    .block_on(installer::install_from_marketplace(&source, &dir))
            }
            .map_err(|e| format!("install: {e:#}"))?;
            println!("Installed {}@{}", manifest.canonical_id(), manifest.version);
        }
        ExtensionAction::Uninstall(id) => {
            let safe = manifest::sanitize_ext_id(&id).map_err(|e| e.to_string())?;
            if !dir.join(&safe).is_dir() {
                return Err(format!("not installed: {id}"));
            }
            installer::uninstall(&safe, &dir).map_err(|e| e.to_string())?;
            println!("Uninstalled {safe}");
        }
    }
    Ok(())
}
