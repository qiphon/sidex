//! Test-first contract for the pure native scheduler used by the WASM host.
//! Intentionally references the planned production module; no substitute
//! scheduler is implemented in the test. Until the module exists this target
//! fails to compile (reported separately by the P0 runner).
use sidex_extensions::wasm_scheduler::ProviderScheduler;
use std::sync::{atomic::{AtomicBool, Ordering}, mpsc, Arc};
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(2);

fn scheduler() -> Arc<ProviderScheduler> {
    let scheduler = Arc::new(ProviderScheduler::new());
    scheduler.register("typescript", &["typescript", "javascript"]).unwrap();
    scheduler.register("css", &["css"]).unwrap();
    scheduler
}

#[test]
fn p0_wasm_only_matching_language_providers_are_selected() {
    let scheduler = scheduler();
    assert_eq!(scheduler.matching("typescript"), vec!["typescript".to_owned()]);
    assert_eq!(scheduler.matching("css"), vec!["css".to_owned()]);
    assert!(scheduler.matching("rust").is_empty());
}

#[test]
fn p0_wasm_slow_plugin_does_not_delay_another_plugin_or_registry() {
    let scheduler = scheduler();
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let slow_scheduler = Arc::clone(&scheduler);
    let slow = std::thread::spawn(move || slow_scheduler.run("typescript", || {
        started_tx.send(()).unwrap();
        release_rx.recv_timeout(WAIT * 3).map_err(|e| e.to_string())?;
        Ok("slow")
    }));
    started_rx.recv_timeout(WAIT).unwrap();
    let (fast_tx, fast_rx) = mpsc::channel();
    let fast_scheduler = Arc::clone(&scheduler);
    let fast = std::thread::spawn(move || {
        let matches = fast_scheduler.matching("css");
        let result = fast_scheduler.run("css", || Ok("fast"));
        fast_tx.send((matches, result)).unwrap();
    });
    let result = fast_rx.recv_timeout(WAIT);
    // Always release before asserting so failure cannot strand the worker.
    release_tx.send(()).unwrap();
    slow.join().unwrap().unwrap();
    fast.join().unwrap();
    let (matches, outcome) = result.expect("unrelated provider blocked behind slow TS request");
    assert_eq!(matches, vec!["css".to_owned()]);
    assert_eq!(outcome.unwrap(), "fast");
}

#[test]
fn p0_wasm_same_plugin_executes_serially() {
    let scheduler = scheduler();
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let first = Arc::clone(&scheduler);
    let first_job = std::thread::spawn(move || first.run("typescript", || {
        entered_tx.send(1).unwrap();
        release_rx.recv_timeout(WAIT * 3).map_err(|e| e.to_string())?;
        Ok(())
    }));
    assert_eq!(entered_rx.recv_timeout(WAIT).unwrap(), 1);
    let (attempt_tx, attempt_rx) = mpsc::channel();
    let (second_tx, second_rx) = mpsc::channel();
    let second = Arc::clone(&scheduler);
    let second_job = std::thread::spawn(move || {
        attempt_tx.send(()).unwrap();
        second.run("typescript", || { second_tx.send(()).unwrap(); Ok(()) })
    });
    attempt_rx.recv_timeout(WAIT).unwrap();
    let overlapped = second_rx.recv_timeout(Duration::from_millis(100)).is_ok();
    release_tx.send(()).unwrap();
    first_job.join().unwrap().unwrap();
    second_job.join().unwrap().unwrap();
    assert!(!overlapped, "two calls must never access one plugin's Store simultaneously");
}

#[test]
fn p0_wasm_failed_job_does_not_poison_other_jobs() {
    let scheduler = scheduler();
    assert!(scheduler.run::<()>("typescript", || Err("provider failed".into())).is_err());
    assert_eq!(scheduler.run("css", || Ok(42)).unwrap(), 42);
    assert_eq!(scheduler.run("typescript", || Ok(7)).unwrap(), 7);
}

#[test]
fn p0_wasm_unloaded_plugin_cannot_receive_requests() {
    let scheduler = scheduler();
    scheduler.unregister("typescript").unwrap();
    assert!(scheduler.matching("typescript").is_empty());
    assert!(scheduler.run("typescript", || -> Result<(), String> { panic!("unloaded plugin executed") }).is_err());
    assert_eq!(scheduler.run("css", || Ok("active")).unwrap(), "active");
    scheduler.register("typescript", &["typescript"]).unwrap();
    assert_eq!(scheduler.run("typescript", || Ok("fresh")).unwrap(), "fresh");
}

#[test]
fn p0_wasm_cancelled_queued_job_never_executes() {
    let scheduler = scheduler();
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let worker = Arc::clone(&scheduler);
    let slow = std::thread::spawn(move || worker.run("typescript", || {
        started_tx.send(()).unwrap();
        release_rx.recv_timeout(WAIT * 3).map_err(|e| e.to_string())?;
        Ok(())
    }));
    started_rx.recv_timeout(WAIT).unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_worker = Arc::clone(&cancel);
    let queued_scheduler = Arc::clone(&scheduler);
    let (attempt_tx, attempt_rx) = mpsc::channel();
    let ran = Arc::new(AtomicBool::new(false));
    let ran_worker = Arc::clone(&ran);
    let queued = std::thread::spawn(move || {
        attempt_tx.send(()).unwrap();
        queued_scheduler.run_cancellable("typescript", &cancel_worker, || {
            ran_worker.store(true, Ordering::SeqCst);
            Ok(())
        })
    });
    attempt_rx.recv_timeout(WAIT).unwrap();
    cancel.store(true, Ordering::SeqCst);
    release_tx.send(()).unwrap();
    slow.join().unwrap().unwrap();
    assert!(queued.join().unwrap().is_err());
    assert!(!ran.load(Ordering::SeqCst), "cancelled queued work must be discarded before entering Store");
}
#[test]
fn p0_live_provider_slots_isolate_execution_and_disable_unloaded_requests() {
    use sidex_extensions::wasm_scheduler::ProviderSlot;
    use std::sync::{Arc, mpsc};
    use std::time::Duration;
    let ts = Arc::new(ProviderSlot::new(vec!["typescript".into()], 1));
    let rust = Arc::new(ProviderSlot::new(vec!["rust".into()], 2));
    assert!(ts.matches_language("typescript"));
    assert!(!ts.matches_language("rust"));
    let held = ts.lock_active().unwrap();
    let (tx, rx) = mpsc::channel();
    let worker = std::thread::spawn(move || tx.send(*rust.lock_active().unwrap()).unwrap());
    assert_eq!(rx.recv_timeout(Duration::from_secs(1)).unwrap(), 2);
    worker.join().unwrap();
    drop(held);
    ts.deactivate();
    assert!(ts.lock_active().is_none());
    assert!(!ts.matches_language("typescript"));
}
