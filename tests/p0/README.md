# P0 test-first acceptance suite

This is the RED baseline for the P0 performance plan. It adds tests, not the
performance implementation. Do not remove, skip, loosen, or rewrite existing
regressions to make this baseline green. Fix the production behavior, then run
the exact same suite again.

## Running locally

From the repository root with Bun, dependencies, Cargo, and Python 3:

```sh
bun run test:p0
```

The runner attempts **every** suite even when a preceding suite fails. A test
target that cannot compile is red; the separate test cases in that target have
not executed. The exit code is nonzero if any suite is red. The stdio fixture
for the TSRS wire tests requires a POSIX executable script (Linux/macOS); it
does not require a real TSRS binary or network access. The existing real-TSRS
tests remain part of the full regression gate.

| Stage | Suite | Count | Contract |
|---|---|---:|---|
| P0.1 | `extensions-rust/typescript-language-extension/tests/p0_oxc.rs` | 4 | UTF-16/CRLF positions, symbol span, changed source, TSX/JSX, near-linear large file scaling |
| P0.2 | `crates/sidex-lsp/tests/p0_document_sync.rs` | 6 | Small change payload, same input deduplication, Unicode boundaries, CRLF, undo |
| P0.2 | `crates/sidex-lsp/tests/p0_tsrs_wire.rs` | 5 | Actual stdio LSP notifications: open/close, changes, capability negotiation, versions |
| P0.2 | `frontend.test.mjs` | 7 | Frontend IPC, version handling, ordered/coalesced edits, close |
| P0.3 | `crates/sidex-extensions/tests/p0_wasm_scheduler.rs` | 6 | Language routing, separate plugin lanes, same-store serialization, failure isolation, unload, cancellation |
| P0.4 | `frontend.test.mjs` | 6 | Binary write/read, legacy read, slices, 10 MiB payload, error, chunked stream |
| P0.4 | `crates/sidex-workspace/tests/p0_file_io.rs` | 3 | Real file roundtrips, binary bytes, Unicode/CRLF, empty files |
| P0.5 | `frontend.test.mjs` | 3 | Initial build vs delta refresh, coalescing, workspace and disposal lifecycle |
| P0.5 | `crates/sidex-context/tests/p0_incremental_index.rs` | 6 | No-change, edits, create/delete/rename, hashes, BM25 equivalence, localized removal cost |
| **Total** | | **46** | |

## Initial RED baseline

Baseline: remote `fix-ts` commit `c082890a6f8830a6f1ade40272997377cf589492`.
Run on 2026-11-27 using `npm run test:p0` (Linux, debug Rust profile).

| Stage | Passed | Failed | Compile-blocked |
|---|---:|---:|---:|
| P0.1 Oxc | 1 | 3 | 0 |
| P0.2 document sync / TSRS | 8 | 10 | 0 |
| P0.3 WASM scheduler | 0 | 0 | 6 |
| P0.4 binary file I/O | 6 | 3 | 0 |
| P0.5 incremental indexing | 2 | 7 | 0 |
| **Total** | **17** | **23** | **6** |

All seven targets were attempted; the runner returned 1. Forty new cases
actually executed. The six scheduler cases could not execute because
`sidex_extensions::wasm_scheduler` does not exist yet (E0432).

- Oxc: 2,000 declarations 1.777 s, 8,000 declarations 29.665 s on the
  unoptimized test build (16.69x vs 7x budget). The same four cases built
  with an optimized test wrapper and the existing debug dependencies showed
  75.04 ms and 1,071.58 ms (14.28x). Both are RED, and the symbol ranges
  include unwanted type annotations.
- Document sync: Unicode positions count scalar values instead of UTF-16
  units, a shared UTF-8 prefix can cause a panic, and the real TSRS client
  sends full text even when the server advertises incremental sync.
- File I/O: Rust roundtrips passed, but the actual frontend expanded typed
  arrays into JSON number arrays; the stream API was absent.
- Indexing: refreshing without a watcher missed modifications, create/delete
  and rename; incremental BM25 scoring differed from a fresh build. A single
  file removal took 397.70 ms, versus 388.85 ms for the full rebuild (1.023x).
- The planned frontend incremental IPC, document queue, and index refresh
  controller are not implemented; their acceptance assertions remain red.

## New production interfaces locked by the tests

The frontend tests bundle actual SideX TypeScript modules and mock only the
Tauri transport. The same tests will execute the new APIs when implemented.

- `extensionPlatformClient.wasmApplyDocumentChanges(uri, languageId, previousVersion, version, changes)`
  invokes `wasm_apply_document_changes`; changes use LSP 0-based UTF-16 ranges
  and are applied in order to the preceding snapshot. Reject a stale base
  rather than silently overwriting the current document.
- `documentSyncQueue.ts`: export `DocumentSyncQueue(transport)` with asynchronous
  `open(document)`, `change(batch)`, `flush(uri)`, `close(uri)` methods. The
  transport has `open`, `change`, `close`. Adjacent versions can be batched in
  one IPC call; flush establishes the synchronization barrier before provider
  requests; close flushes pending edits and prevents further changes until a
  new open.
- Rust `sidex_extensions::wasm_scheduler::ProviderScheduler` provides `new`,
  `register(id, languages)`, `matching(language)`, `run(id, task)`,
  `run_cancellable(id, cancelled, task)`, `unregister(id)`. Calls to one Store
  serialize, distinct plugins do not block one another, and the registry does
  not stay locked over provider execution. This is a planned production module;
  the initial scheduler test target does not compile until it exists and is
  exported. The integration must move the real WASM dispatch path onto it.
- `TauriFileSystemProvider` retains `readFile/writeFile`, supports a raw binary
  body for writes and legacy number-array responses for compatibility, and
  implements `readFileStream(resource, options, token)` with bounded binary
  `read_file_chunk` requests (path, offset, length), at most 1 MiB per chunk.
- `indexRefreshController.ts`: export `IndexRefreshController(transport)`,
  with `activate(root)`, `refresh()`, `dispose()`. `transport.build(root)` is
  initial setup; periodic calls must use `transport.refresh(root)` and share
  in-flight work. `IncrementalIndexer.update()` must reconcile changes even
  without a watcher, and unchanged content must not be re-chunked.

## Performance gates and follow-up integration

The Oxc test uses a 4x size difference and a median of five runs; elapsed time
must grow by at most 7x, avoiding hardware-specific false failures. The
single-file BM25 removal takes no more than 60% of a fresh build for 12,000
chunks (median of three). These are deliberately generous regression guards,
not claims about release performance. Compare absolute 8,000-declaration
latency (target 80 ms) and editor/IPC p95 in an equivalent release environment.

The tests do not substitute for full desktop measurement: the scheduler must
be wired into the real Wasmtime runtime, the editor into its real document
queue, the indexing timer into the actual refresh controller, and the binary
IPC/stream commands into Tauri. During P0 implementation, add the necessary
desktop integration tests before each wiring change. Verify resource release,
persistent-index reuse, full-text resync after a version mismatch, stream
cancellation, and actual bytes over IPC end-to-end; the local unit/wire tests
alone cannot prove the production desktop latency budget.

## GREEN verification after Bun migration and P0 fixes

The original seven test groups were re-run without changing their assertions:
46 of 46 P0 acceptance cases passed, with no failed or compile-blocked targets.
Two additional native tests validate transactional UTF-16 document edits and
invalid-coordinate rejection. The Oxc benchmark measured 22.05 ms for 2,000
declarations and 90.10 ms for 8,000 (4.09x, under the 7x budget). Removing a file
from the BM25 index took 7.66 ms versus 425.61 ms for rebuilding (1.8%).

The frontend now invokes incremental document IPC, binary file commands and
the delta index refresh command. The native provider scheduler is implemented
and its isolated concurrency tests pass, but migrating all Wasmtime dispatch
calls away from the existing runtime-wide mutex and exercising the installed
desktop app remain follow-up integration work. No local Tauri build was run.
