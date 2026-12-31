//! Platform-specific install backends.
//!
//! Each OS has its own `install` function. Every backend is expected to
//! take the downloaded artifact and leave the running application in a
//! state where the desktop restart command can
//! relaunch on the next startup.

use std::path::{Path, PathBuf};

use crate::UpdateResult;

// Launch the new workbench directly, with normal session restoration.
#[cfg(any(target_os = "linux", target_os = "macos"))]
const RESTART_ARGS: [&str; 2] = ["--sidex-desktop-child", "--sidex-update-restart"];

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "windows")]
pub mod windows;

/// Pin the real executable at startup. On macOS a CLI window can report
/// the shell symlink as its executable, even after that link is retargeted.
pub(crate) struct Installation {
    executable: PathBuf,
}

impl Installation {
    pub(crate) fn current() -> UpdateResult<Self> {
        let executable = std::env::current_exe()?;
        // AppImage processes mount the same file at different temporary paths.
        #[cfg(target_os = "linux")]
        let executable = std::env::var_os("APPIMAGE").map_or(executable, PathBuf::from);
        Self::new(&executable)
    }

    fn new(executable: &Path) -> UpdateResult<Self> {
        Ok(Self {
            executable: executable.canonicalize()?,
        })
    }

    pub(crate) fn executable(&self) -> &Path {
        &self.executable
    }

    #[cfg(any(target_os = "macos", all(test, unix)))]
    fn macos_bundle(&self) -> UpdateResult<&Path> {
        // Only the main executable layout identifies the app we may replace.
        // A standalone build inside some other .app is not an install target.
        self.executable
            .parent()
            .filter(|dir| dir.ends_with("Contents/MacOS"))
            .and_then(Path::parent)
            .and_then(Path::parent)
            .filter(|app| {
                app.extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
                    && app.join("Contents/Info.plist").is_file()
                    && self
                        .executable
                        .canonicalize()
                        .is_ok_and(|path| path == self.executable)
            })
            .ok_or_else(|| {
                crate::UpdateError::InstallFailed(
                    "无法定位正在运行的 SideX.app，请从已安装的应用包启动 SideX 后重试。".into(),
                )
            })
    }

    pub(crate) fn root(&self) -> UpdateResult<&Path> {
        if !self.executable.is_file() {
            return Err(crate::UpdateError::InstallFailed(
                "SideX 安装位置已变更，请从当前安装位置重新启动后再更新。".into(),
            ));
        }
        #[cfg(target_os = "macos")]
        {
            self.macos_bundle()
        }
        #[cfg(not(target_os = "macos"))]
        {
            Ok(self.executable())
        }
    }
}

/// Applies the downloaded update to the installed `SideX` bundle.
///
/// On macOS/Linux this replaces the `.app` / `AppImage` in place. On Windows
/// we spawn the extracted installer (or NSIS uninstaller-first helper).
pub async fn install(artifact: &Path) -> UpdateResult<()> {
    install_at(artifact, Installation::current()?.root()?).await
}

pub(crate) async fn install_at(artifact: &Path, root: &Path) -> UpdateResult<()> {
    #[cfg(target_os = "macos")]
    {
        return macos::install(artifact, root).await;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = root;
    #[cfg(target_os = "linux")]
    {
        return linux::install(artifact).await;
    }
    #[cfg(target_os = "windows")]
    {
        return windows::install(artifact).await;
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = artifact;
        Err(crate::UpdateError::InstallFailed(
            "platform not supported".into(),
        ))
    }
}

/// Spawns a detached helper that relaunches the app on exit.
///
/// Each platform provides its own backend because the right UX differs:
/// on macOS we re-open the bundle, on Linux we re-exec the binary, on
/// Windows we hand control to `Update.exe` / the installer.
pub fn relaunch(install_root: &Path) -> UpdateResult<()> {
    #[cfg(target_os = "macos")]
    {
        macos::relaunch(install_root)
    }
    #[cfg(target_os = "linux")]
    {
        linux::relaunch(install_root)
    }
    #[cfg(target_os = "windows")]
    {
        return windows::relaunch(install_root);
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = install_root;
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::windows::Window;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn cli_window_and_direct_launch_pin_the_same_macos_bundle() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("Apps/编辑器 Preview.app");
        let exe = app.join("Contents/MacOS/SideX");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, "running").unwrap();
        fs::write(app.join("Contents/Info.plist"), "plist").unwrap();
        let cli = tmp.path().join("sidex");
        symlink(&exe, &cli).unwrap();

        let direct = Installation::new(&exe).unwrap();
        let child = Installation::new(&cli).unwrap();
        let first = Window::register(tmp.path(), direct.executable()).unwrap();
        let second = Window::register(tmp.path(), child.executable()).unwrap();
        assert!(second.single_window_install().is_err());
        let request = second.begin().unwrap();
        assert!(first.pending().unwrap().is_some());

        // The shell link may disappear or point at a different installation by restart.
        fs::remove_file(&cli).unwrap();
        symlink(std::env::current_exe().unwrap(), &cli).unwrap();
        let root = child.macos_bundle().unwrap();
        assert_eq!(root, app.canonicalize().unwrap());
        assert_eq!(root, direct.macos_bundle().unwrap());
        fs::write(&exe, "replacement").unwrap();
        assert_eq!(child.macos_bundle().unwrap(), root);
        drop(request);
    }

    #[test]
    fn missing_executable_stops_restart_before_shutdown() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("SideX.app/Contents");
        fs::create_dir_all(app.join("MacOS")).unwrap();
        fs::write(app.join("Info.plist"), "plist").unwrap();
        let exe = app.join("MacOS/SideX");
        fs::write(&exe, "running").unwrap();
        let installation = Installation::new(&exe).unwrap();
        installation.root().unwrap();
        fs::remove_file(&exe).unwrap();
        assert!(installation.root().is_err());
    }

    #[test]
    fn refuse_to_install_into_an_unrelated_enclosing_app_or_a_standalone_binary() {
        let tmp = tempfile::tempdir().unwrap();
        for name in [
            "SideX",
            "Other.app/Contents/Resources/SideX",
            "Fake.app/Contents/MacOS/SideX",
        ] {
            let exe = tmp.path().join(name);
            fs::create_dir_all(exe.parent().unwrap()).unwrap();
            fs::write(&exe, "binary").unwrap();
            assert!(Installation::new(&exe).unwrap().macos_bundle().is_err());
        }
    }
}
