// Exercise the desktop watcher with real directory notifications, independent of a WebView.
use sidex_workspace::watch_sessions::{WatchOptions, WatchStore};
use std::time::Duration;
use tokio::{sync::mpsc, time::timeout};

fn options(ext: &str) -> WatchOptions {
    WatchOptions {
        recursive: true,
        debounce_ms: Some(30),
        file_extensions: Some(vec![ext.to_string()]),
        ignore_patterns: None,
        emit_content: Some(true),
    }
}

#[tokio::test]
async fn same_tree_shares_native_source_with_independent_filters_and_lifetimes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir
        .path()
        .canonicalize()
        .unwrap()
        .to_string_lossy()
        .to_string();
    let a = dir.path().canonicalize().unwrap().join("测试.kt");
    let b = dir.path().canonicalize().unwrap().join("view.xml");
    let store = WatchStore::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let other = tx.clone();
    let one = store
        .start(&[root.clone(), root.clone()], options("kt"), move |batch| {
            let _ = tx.send(batch);
        })
        .unwrap();
    let two = store
        .start(&[root], options("xml"), move |batch| {
            let _ = other.send(batch);
        })
        .unwrap();
    assert_ne!(one, two);
    assert_eq!(store.source_count(), 1);
    std::fs::write(&a, "first").unwrap();
    std::fs::write(&b, "second").unwrap();
    let mut seen = std::collections::HashSet::new();
    timeout(Duration::from_secs(5), async {
        while seen.len() < 2 {
            let batch = rx.recv().await.unwrap();
            let (path, text) = if batch.watch_id == one {
                (&a, "first")
            } else {
                (&b, "second")
            };
            assert_eq!(batch.events.len(), 1);
            assert_eq!(batch.events[0].path, path.to_string_lossy());
            assert_eq!(batch.events[0].content.as_deref(), Some(text));
            seen.insert(batch.watch_id);
        }
    })
    .await
    .unwrap();
    store.stop(one).unwrap();
    assert_eq!(store.source_count(), 1);
    store.update_patterns(two, &["*.xml".into()]).unwrap();
    std::fs::write(&b, "ignored").unwrap();
    std::fs::write(&a, "stopped").unwrap();
    assert!(timeout(Duration::from_millis(250), rx.recv())
        .await
        .is_err());
    store.update_patterns(two, &[]).unwrap();
    std::fs::write(&b, "still active").unwrap();
    let batch = timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(batch.watch_id, two);
    assert_eq!(batch.events[0].content.as_deref(), Some("still active"));
    store.stop(two).unwrap();
    assert_eq!(store.source_count(), 0);
    assert_eq!(store.list().unwrap(), Vec::<u32>::new());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_starts_do_not_repeat_tree_walk_or_share_recursion_modes() {
    let dir = tempfile::tempdir().unwrap();
    let store = std::sync::Arc::new(WatchStore::new());
    let mut jobs = Vec::new();
    for idx in 0..12 {
        let store = store.clone();
        let root = dir
            .path()
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .to_string();
        jobs.push(tokio::task::spawn_blocking(move || {
            let mut opts = options("kt");
            opts.recursive = idx > 0;
            store.start(&[root], opts, |_| {}).unwrap()
        }));
    }
    for job in jobs {
        job.await.unwrap();
    }
    assert_eq!(store.list().unwrap().len(), 12);
    assert_eq!(store.source_count(), 2);
    for id in store.list().unwrap() {
        store.stop(id).unwrap();
    }
    assert_eq!(store.source_count(), 0);
    assert!(store.start(&[], options("kt"), |_| {}).is_err());
}

#[tokio::test]
async fn burst_is_split_into_bounded_batches_without_losing_unique_paths() {
    let root = tempfile::tempdir().unwrap();
    let store = WatchStore::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let id = store
        .start(
            &[root.path().to_string_lossy().into_owned()],
            options("kt"),
            move |batch| {
                let _ = tx.send(batch);
            },
        )
        .unwrap();
    for index in 0..600 {
        std::fs::write(root.path().join(format!("File{index}.kt")), "test").unwrap();
    }
    let mut files = std::collections::HashSet::new();
    timeout(Duration::from_secs(8), async {
        while files.len() < 600 {
            let batch = rx.recv().await.unwrap();
            assert!(batch.events.len() <= 256);
            for event in batch.events {
                files.insert(event.path);
            }
        }
    })
    .await
    .unwrap();
    store.stop(id).unwrap();
}

#[tokio::test]
async fn recursive_discovery_leaves_room_for_small_watches_and_cancels_on_reload() {
    let store = std::sync::Arc::new(WatchStore::new());
    let first = store.reserve_recursive(true).await.unwrap();
    let second = store.reserve_recursive(true).await.unwrap();
    let mut queued = std::pin::pin!(store.reserve_recursive(true));
    if cfg!(any(target_os = "linux", target_os = "android")) {
        assert!(first.is_some() && second.is_some());
        assert!(timeout(Duration::from_millis(50), &mut queued)
            .await
            .is_err());
    } else {
        // Native subtree backends such as FSEvents don't enumerate on registration.
        assert!(first.is_none() && second.is_none());
    }
    assert!(
        timeout(Duration::from_secs(1), store.reserve_recursive(false))
            .await
            .unwrap()
            .unwrap()
            .is_none()
    );
    let root = tempfile::tempdir().unwrap();
    let path = root.path().to_string_lossy().into_owned();
    let mut opts = options("kt");
    opts.recursive = false;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let id = store
        .start(std::slice::from_ref(&path), opts, move |batch| {
            let _ = tx.send(batch);
        })
        .unwrap();
    assert!(store.is_active(id).unwrap());
    let cleanup = store.clone().retire();
    assert!(timeout(Duration::from_secs(1), &mut queued)
        .await
        .unwrap()
        .is_err());
    assert!(store.reserve_recursive(false).await.is_err());
    assert!(store.start(&[path], options("kt"), |_| {}).is_err());
    std::fs::write(root.path().join("retired.kt"), "retired").unwrap();
    assert!(timeout(Duration::from_millis(150), rx.recv())
        .await
        .is_err());
    cleanup();
    assert_eq!(store.list().unwrap(), Vec::<u32>::new());
    assert_eq!(store.source_count(), 0);
}

#[tokio::test]
async fn recursive_watch_covers_renamed_subtrees_and_subsequent_edits() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let root = base.join("android");
    let module = base.join("outside");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir_all(module.join("src/main")).unwrap();
    std::fs::write(module.join("src/main/App.kt"), "initial").unwrap();
    let store = WatchStore::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut opts = options("kt");
    opts.file_extensions = None;
    let id = store
        .start(&[root.to_string_lossy().into_owned()], opts, move |batch| {
            let _ = tx.send(batch);
        })
        .unwrap();
    std::fs::rename(module, root.join("app")).unwrap();
    timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let target = root.join("app/src/main/App.kt");
    std::fs::write(&target, "updated").unwrap();
    timeout(Duration::from_secs(5), async {
        loop {
            let batch = rx.recv().await.unwrap();
            assert_eq!(batch.watch_id, id);
            if batch.events.iter().any(|event| {
                event.path == target.to_string_lossy()
                    && event.content.as_deref() == Some("updated")
            }) {
                break;
            }
        }
    })
    .await
    .unwrap();
    store.stop(id).unwrap();
}
