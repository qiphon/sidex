//! Replace the outer `AppImage`, never a mounted executable or a package-managed binary.
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use tokio::task;

use crate::{UpdateError, UpdateResult};

pub(super) async fn install(artifact: &Path) -> UpdateResult<()> {
    let artifact = artifact.to_path_buf();
    task::spawn_blocking(move || install_blocking(&artifact))
        .await
        .map_err(|e| UpdateError::InstallFailed(format!("join error: {e}")))?
}

fn install_blocking(artifact: &Path) -> UpdateResult<()> {
    replace_appimage(&image_path()?, artifact)
}

fn image_path() -> UpdateResult<PathBuf> {
    let current = std::env::current_exe()?;
    let path = std::env::var_os("APPIMAGE").map_or(current, PathBuf::from);
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("AppImage"))
    {
        return Err(UpdateError::InstallFailed(
            "请使用系统包管理器升级 deb/rpm 安装，自动替换仅支持 AppImage".into(),
        ));
    }
    Ok(fs::canonicalize(path)?)
}

pub(super) fn relaunch(_: &Path) -> UpdateResult<()> {
    Command::new(image_path()?)
        .args(super::RESTART_ARGS)
        .env_remove("APPIMAGE")
        .env_remove("APPDIR")
        .spawn()?;
    Ok(())
}

fn replace_appimage(current: &Path, artifact: &Path) -> UpdateResult<()> {
    let parent = current
        .parent()
        .ok_or_else(|| UpdateError::InstallFailed("Invalid AppImage path".into()))?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    std::io::copy(&mut fs::File::open(artifact)?, tmp.as_file_mut())?;
    tmp.as_file()
        .set_permissions(fs::metadata(current)?.permissions())?;
    tmp.as_file().sync_all()?;
    tmp.persist(current).map_err(|e| e.error)?;
    Ok(())
}

#[test]
fn replaces_image_atomically_without_touching_running_inode() {
    let tmp = tempfile::tempdir().unwrap();
    let current = tmp.path().join("SideX.AppImage");
    let staged = tmp.path().join("next");
    let running = tmp.path().join("running");
    fs::write(&current, b"old").unwrap();
    fs::hard_link(&current, &running).unwrap();
    fs::write(&staged, b"new").unwrap();
    replace_appimage(&current, &staged).unwrap();
    assert_eq!(fs::read(current).unwrap(), b"new");
    assert_eq!(fs::read(running).unwrap(), b"old");
}
