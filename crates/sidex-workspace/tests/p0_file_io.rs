use sidex_workspace::file_ops::{read_file_bytes, write_file_bytes};

#[test]
fn p0_file_io_large_binary_roundtrip_exact() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("large.dat");
    let bytes: Vec<u8> = (0..10 * 1024 * 1024).map(|i| (i % 256) as u8).collect();
    write_file_bytes(&path, &bytes).unwrap();
    assert_eq!(std::fs::metadata(&path).unwrap().len(), bytes.len() as u64);
    assert!(read_file_bytes(&path).unwrap() == bytes, "large binary file changed during roundtrip");
}

#[test]
fn p0_file_io_empty_and_non_utf8_preserve_exact_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("data.bin");
    write_file_bytes(&path, &[0, 0xff, 0x80, 0x0d, 0x0a]).unwrap();
    assert_eq!(read_file_bytes(&path).unwrap(), vec![0, 0xff, 0x80, 0x0d, 0x0a]);
    write_file_bytes(&path, &[]).unwrap();
    assert!(read_file_bytes(&path).unwrap().is_empty());
}

#[test]
fn p0_file_io_unicode_and_crlf_preserved_without_reencoding() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("unicode.txt");
    let source = "第一行😀\r\n第二行e\u{301}\r\n".as_bytes();
    write_file_bytes(&path, source).unwrap();
    assert_eq!(read_file_bytes(&path).unwrap(), source);
}

#[test]
fn p0_file_io_tree_listing_keeps_order_without_file_metadata() {
    use sidex_workspace::file_ops::{read_dir, read_dir_types};

    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("zFolder")).unwrap();
    for name in ["hello.kt", "alpha.kt", "Beta.kt", "文档.kt"] {
        std::fs::write(dir.path().join(name), b"test").unwrap();
    }
    let tree = read_dir_types(dir.path()).unwrap();
    let names: Vec<_> = tree.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        names,
        ["zFolder", "alpha.kt", "Beta.kt", "hello.kt", "文档.kt"]
    );
    let full = read_dir(dir.path()).unwrap();
    assert_eq!(full.len(), tree.len());
    for (entry, summary) in full.iter().zip(tree) {
        assert_eq!(
            serde_json::to_value(summary).unwrap(),
            serde_json::json!({
                "name": entry.name, "is_dir": entry.is_dir, "is_symlink": entry.is_symlink
            })
        );
        if !entry.is_dir {
            assert!(entry.is_file);
            assert_eq!(entry.size, 4);
            assert_eq!(
                std::path::Path::new(&entry.path),
                dir.path().join(&entry.name)
            );
        }
    }
    assert!(read_dir_types(&dir.path().join("hello.kt")).is_err());
}

#[cfg(unix)]
#[test]
fn p0_file_io_tree_listing_does_not_follow_symlinks() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    symlink(".", dir.path().join("self")).unwrap();
    symlink("missing", dir.path().join("broken")).unwrap();
    let tree = sidex_workspace::file_ops::read_dir_types(dir.path()).unwrap();
    assert_eq!(tree.len(), 2);
    assert!(tree.iter().all(|entry| entry.is_symlink && !entry.is_dir));
}
