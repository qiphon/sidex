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
