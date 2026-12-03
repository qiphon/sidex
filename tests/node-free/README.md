# SideX Bun-only acceptance tests (test-first)

The target is **no Node.js executable, no npm/npx dependency, no Node
fallback in the desktop application**. Node-compatible APIs (`node:fs`,
`node_modules`, etc.) are intentionally allowed. These tests describe the
target, not the current implementation.

## Run and interpret

Before migration, the existing Node test runner can report the initial red
baseline without installing dependencies:

```sh
node --test tests/node-free/*.test.mjs
```

After migration, run from a clean checkout with Bun, Rust, Go and platform
build prerequisites, but **without** Node/npm/npx:

```sh
bun run test:node-free
bun test tests/node-free/clean-host.test.mjs --timeout 1800000
```

The clean-host suite installs frozen dependencies and performs real builds
and regression commands, so run it in an isolated build workspace. Missing
Bun and the presence of Node on PATH are failures, not successful skips.
Do not run multiple clean-host suites against the same checkout simultaneously.

Run the existing Bun-only extension host, language service and compatibility
tests with `SIDEX_REQUIRE_BUN_TESTS=1` and `SIDEX_TEST_BUN_BINARY` pointing to
the chosen executable, or Bun on PATH. The latter variable is also accepted
by the native Rust tests. For staged runtime smoke tests, set
`SIDEX_TEST_PACKAGED_RUNTIME=1` so missing resources are failures.

## Coverage and release gates

| Gate | Executable contract / existing regression | Required result |
| --- | --- | --- |
| Dependency and tooling | `contracts`, `clean-host` | Frozen Bun install; no Node commands in project scripts or CI |
| Build | `clean-host`, release tests | Real frontend build including metadata and WASM |
| Desktop resources | `packaging`, previous packaging tests | Bun and TSRS for each platform/arch; no Node download or binary; missing Bun fails |
| Runtime selection | `contracts`, Rust `js_runtime` | Bun-only even for legacy/invalid preferences; missing Bun never selects Node |
| Node-compatible APIs | `runtime`, `bun-migration/node-api` | Actual Bun process, file/Unicode/worker/stream/HTTP/native module semantics |
| Plugin host | `bun-migration/extension-host` | Actual host CJS/ESM activation, RPC, command identity, disposal and supervisor exit |
| TS navigation | `bun-migration/tsserver`, Rust `tsserver_navigation`, `direct_ts_navigation`, `packaged_tsserver` | Real Bun tsserver; local/dependency definitions, references, unsaved files and type services |
| Editor regressions | existing release, highlighting, editor-p0, parity | Quick Open, syntax, themes, file preview, workbench, native APIs |
| Marketplace / settings / AI | existing marketplace, backup, preferences and release suites | Existing assertions pass with no Node on PATH |

The packaging unit tests use fake downloads to verify staging decisions for
macOS, Windows and Linux on both x64 and ARM64 without needing six hosts.
They do **not** prove the binaries can run on those architectures. The
release gate still requires building and installing real packages on the
matching hosts (including macOS Universal), verifying the installed resource
tree, and starting the editor with no Node installed. During an actual
extension activation and TypeScript definition request, inspect the editor's
child process tree: only Bun may be used as the JavaScript engine. Verify
missing/corrupt bundled Bun reports a diagnostic instead of selecting system
Node. Also validate Cmd/Ctrl+Click, marketplace installation, live AI chat,
backup/restore, and cold-start and memory comparisons against the current
release on a matching machine. Those installed-GUI and performance checks
are still release/manual checks, not claimed as automated by this suite.

Existing non-runtime feature assertions are retained. The previous tests
which specifically required a Node fallback have been inverted to require
its absence; the underlying Bun/TSRS/TypeScript assertions remain.

## Initial baseline

On `fix-ts` at `d6a87f32` (Linux, Node 24, no Bun or Cargo available):
75 new test cases executed, 19 passed, 56 failed, 0 skipped. The failures
include existing npm/Node dependencies, missing Bun lockfile, Node staging
and runtime selection; clean-host/Bun probes are also blocked by the current
test machine. Native Rust and real installed package validation remain
unverified until the required tools and matching platforms are available.

## Bun-only migration verification

With Bun 1.4.5, Rust/Cargo 1.100.1 and Go 1.26.11 installed, the build and
tests were run with a PATH that contains none of Node, npm or npx.

- Frozen dependency installation: passed (Bun lockfile).
- `bun run test:node-free`: 67 passed, zero failed.
- `bun run build`: passed, including all 59 release, highlighting and Bun
  compatibility tests and the postbuild resource verifier.
- Clean-host environment, frozen install, real frontend build, marketplace,
  backup (retested after increasing the runner timeout), preferences,
  TypeScript navigation, editor regression and Bun compatibility: passed.
- Void parity: 1,534 passing, 18 pre-existing pending.
- Git and local AI server client: 12 and 18 passing, respectively.
- The sidex-lsp native suite passed its executed tests; packaged runtime
  and pinned TSRS integration checks still require their staged artifacts.
- Follow-up fixes: `test:p0` now passes all 46 original acceptance cases;
  `test:all` exits successfully. The frontend production build and resource
  verification were repeated successfully. All 10 clean-host end-to-end
  acceptance cases passed in a single run (96.23 s). See `tests/p0/README.md` for the
  historical RED baseline and remaining desktop integration limitations.

Local Tauri build and actual installer validation are explicitly out of the
local verification scope; the GitHub release workflow must perform them.
