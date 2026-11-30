use std::{
    fs, io,
    path::{Path, PathBuf},
};

fn command_path(bin: &Path) -> PathBuf {
    bin.join("sidex")
}

fn existing_owned(executable: &Path, link: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(link) {
        Ok(meta)
            if meta.file_type().is_symlink()
                && fs::read_link(link).ok().as_deref() == Some(executable) =>
        {
            Ok(true)
        }
        Ok(_) => Err("sidex command already exists and is not owned by this installation".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

pub fn install_link(executable: &Path, bin: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(bin).map_err(|e| e.to_string())?;
    let link = command_path(bin);
    if !existing_owned(executable, &link)? {
        std::os::unix::fs::symlink(executable, &link).map_err(|e| e.to_string())?;
    }
    Ok(link)
}

pub fn uninstall_link(executable: &Path, bin: &Path) -> Result<bool, String> {
    let link = command_path(bin);
    if !existing_owned(executable, &link)? {
        return Ok(false);
    }
    fs::remove_file(link).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Prefer the conventional macOS PATH directory when writable; never replace
/// another installation. Fall back to a user-owned directory on permission errors.
pub fn install_default(
    executable: &Path,
    home: &Path,
    preferred: Option<&Path>,
) -> Result<PathBuf, String> {
    if let Some(bin) = preferred {
        let link = command_path(bin);
        if existing_owned(executable, &link)? {
            return Ok(link);
        }
        match fs::create_dir_all(bin).and_then(|_| std::os::unix::fs::symlink(executable, &link)) {
            Ok(()) => return Ok(link),
            Err(e)
                if e.kind() == io::ErrorKind::PermissionDenied
                    || e.kind() == io::ErrorKind::ReadOnlyFilesystem => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    install_link(executable, &home.join(".local/bin"))
}

pub fn uninstall_default(
    executable: &Path,
    home: &Path,
    preferred: Option<&Path>,
) -> Result<bool, String> {
    let mut removed = false;
    if let Some(bin) = preferred {
        let link = command_path(bin);
        if fs::read_link(&link).ok().as_deref() == Some(executable) {
            removed |= uninstall_link(executable, bin)?;
        }
    }
    let bin = home.join(".local/bin");
    if fs::read_link(command_path(&bin)).ok().as_deref() == Some(executable) {
        removed |= uninstall_link(executable, &bin)?;
    }
    Ok(removed)
}
