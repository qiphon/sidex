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
