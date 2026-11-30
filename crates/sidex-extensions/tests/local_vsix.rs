use sidex_extensions::installer::install_from_vsix;
use std::{fs, io::Write, path::Path};

fn package(path: &Path, version: &str, content: &str) {
    let mut zip = zip::ZipWriter::new(fs::File::create(path).unwrap());
    let opts = zip::write::SimpleFileOptions::default();
    zip.start_file("extension/package.json", opts).unwrap();
    write!(zip, "{{\"name\":\"demo\",\"publisher\":\"sample\",\"version\":\"{version}\",\"engines\":{{\"vscode\":\"*\"}}}}").unwrap();
    zip.start_file(content, opts).unwrap();
    zip.write_all(b"example").unwrap();
    zip.finish().unwrap();
}

#[test]
fn offline_upgrade_replaces_old_files_and_failed_install_preserves_existing() {
    let temp = tempfile::tempdir().unwrap();
    let target = temp.path().join("installed");
    let first = temp.path().join("first.vsix");
    let second = temp.path().join("second.vsix");
    package(&first, "1.0.0", "extension/old.txt");
    package(&second, "2.0.0", "extension/new.txt");
    install_from_vsix(&first, &target).unwrap();
    install_from_vsix(&second, &target).unwrap();
    let installed = target.join("sample.demo");
    assert!(!installed.join("old.txt").exists());
    assert_eq!(fs::read(installed.join("new.txt")).unwrap(), b"example");
    fs::write(&first, b"not a zip").unwrap();
    assert!(install_from_vsix(&first, &target).is_err());
    assert_eq!(fs::read(installed.join("new.txt")).unwrap(), b"example");
}
