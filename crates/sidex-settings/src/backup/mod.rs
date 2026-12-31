pub mod baidu;
mod device;
pub mod full;
mod login;
mod loopback;
pub mod runtime;
pub mod scheduler;
pub mod snapshot;
pub mod v2;
pub mod v2_archive;
mod webdav;

// Backup-owned basenames only. Never send a server-supplied path to DELETE.
fn valid_name(folder: &str, name: &str) -> bool {
    let nonce = |s: &str| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit());
    match folder {
        "config" => webdav::snapshot_time(name).is_some(),
        "objects" => name.split_once('-').is_some_and(|(id, part)| {
            nonce(id) && part.parse::<u32>().is_ok_and(|n| n.to_string() == part)
        }),
        _ => false,
    }
}
