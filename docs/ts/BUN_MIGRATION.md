# SideX Bun-only runtime

Bun is the only desktop JavaScript runtime for the extension host and tsserver.
The native Oxc/TSRS engine is unchanged. Node.js is not bundled or used as a fallback.

## Try it

Install Bun 1.4.5 or point SideX at its executable. From a development shell:

```sh
SIDEX_BUN_BINARY=/absolute/path/to/bun bun run tauri dev
```

Use separate overrides to isolate regressions:

| Setting | Meaning |
| --- | --- |
| No override | Use Bun for both roles |
| `SIDEX_JS_RUNTIME=bun` | Request Bun for both roles |
| `SIDEX_TS_RUNTIME=bun` | Request Bun only for tsserver |
| `SIDEX_EXTENSION_RUNTIME=bun` | Request Bun only for the extension host |
| `SIDEX_BUN_BINARY` | Explicit executable, before bundled and PATH candidates |
| `SIDEX_TS_BACKEND=tsserver` | Force the tsserver engine instead of TSRS |

If Bun is not found or fails its engine probe, the role reports an error.
Legacy runtime preferences do not select Node. JavaScript and TypeScript hooks,
CSS language service and discovered package scripts use Bun. Explicit user-authored
npm tasks and Node.js debugging remain external-project compatibility features;
they require the user's own runtime and are never used as a SideX runtime fallback.
Bun debugging requires a compatible debug adapter and is not inferred from Node.js DAP compatibility.

## Module loading

Node's async ESM hook is not usable on Bun. The Bun host prepares a private
package with conditional CJS/ESM exports; `NODE_PATH` resolves the bare
`vscode` package, a CommonJS resolver supplies the canonical API object, and
a Bun runtime onLoad hook handles installed `node_modules/vscode` shadow
packages. The host generates the ESM named export list from its actual API.
An earlier global tsconfig override approach was rejected by a regression
test because it erased extensions' own tsconfig aliases.

The shim is created in a per-host temporary directory, not in the installed
app or any installed extension. Bun is launched with auto-install disabled.
This is a compatibility layer, not a security sandbox. Unusual package
resolution schemes (e.g. a plugin deliberately remapping vscode to another
file), API parity and V8-specific native addons still need validation.

## Test and package

```sh
bun install --frozen-lockfile
SIDEX_TEST_BUN_BINARY=/absolute/path/to/bun bun run test:bun
SIDEX_TEST_BUN_BINARY=/absolute/path/to/bun cargo test -p sidex-lsp --locked --test js_runtime
```

Normal frontend release tests run on Bun. The explicit Bun test command fails if Bun is missing. Every
desktop build stages pinned Bun for the target OS's x64 and arm64 variants
alongside TSRS, and runs the same tests with the staged host-arch
Bun executable before bundling:

```sh
# Build WASM components first as described in OXC_MIGRATION.md.
bun run build:desktop
# For an actual Tauri installer:
bun run tauri build
```

If Bun cannot be staged or tested, desktop packaging fails rather than producing an installer without its required runtime.

## Acceptance matrix

| Area | Automated coverage in this preview | Remaining release gate |
| --- | --- | --- |
| Module loading (M01-M12) | CJS/ESM default, named, namespace and dynamic imports; same API; local package shadow; plugin-local aliases | cyclic dependency and real marketplace extension matrix |
| Host/IPC (H01-H10) | actual loopback WebSocket, child fork, initialization, command RPC, concurrent request IDs, large Unicode payload, deactivation | crash restart, multi-window isolation, lifecycle stress |
| TS (T01-T15) | actual tsserver on Bun, definition, aliases, packages, references, hover, type definition, implementation, rename, diagnostics, unsaved changes/completion; Rust Bun bridge | GUI TS/TSX highlighting and native fallback smoke on every platform, monorepo |
| Extension features (E01-E12) | actual fixture activation, command registration and deactivation | online/local marketplace, native third-party plugins, storage, watch, webview/tree view |
| Node APIs (N01-N10) | filesystem/Unicode, Buffer, streaming, HTTP, crypto, workers, process arguments/exit, events; real N-API Rollup parser | broader native-addon/HTTPS/proxy matrix, V8-specific addons |
| Debugging (D01-D06) | not asserted by the preview | real debugger, breakpoints, variables, terminal/tasks |
| Packaging (B01-B09) | resource layout, pinned platform and architecture packages, idempotence and missing-binary rejection | install/upgrade/offline GUI on Windows, macOS and Linux |
| Performance (P01-P06) | functional tests are not performance benchmarks | same-machine start, RSS, p95 latency, 24-hour soak, compressed installer size |

The counts reported by the test runner include nested checks;
they are not a claim that all distinct product acceptance cases are closed.
