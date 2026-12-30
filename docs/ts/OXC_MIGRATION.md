# Oxc / TSRS native TypeScript backend

Implementation milestone: initial native TS/JS language service integration.
Desktop builds ship the WASM language component, TSRS and a tsserver
fallback that runs on Bun by default (Node is retained for compatibility).
The default auto mode prefers TSRS but does not claim complete VS
Code extension parity.

## Run the preview

The native executable tested with this implementation is
[`tsrs 7.1.0-beta.tsrs5`](https://github.com/oxc-project/tsrs), using the
TypeScript reference commit reported by `tsrs --version` as
`3e9236361fa9`. Use its platform-native binary and keep its TypeScript standard
library files alongside it. The executable can be installed from the upstream
release or the pinned platform npm package during development; the engine
itself does not need Node.js.

Build the SideX WASM extension (the Rust source tree is discovered by the
development scanner):

```sh
rustup target add wasm32-wasip2
cargo build --manifest-path extensions-rust/Cargo.toml --release \
  --target wasm32-wasip2 -p typescript-language-extension
npm ci
npm run setup
SIDEX_TS_BACKEND=tsrs SIDEX_TSRS_BINARY=/absolute/path/to/tsrs npm run tauri dev
```

On Windows, set the two environment variables in the launch shell and use the
absolute path to the platform executable. `SIDEX_TSRS_BINARY` must point to
an actual executable file. If not set, the backend searches the app's
architecture-specific runtime resource and then PATH for `tsrs`.
No language-server binary is downloaded automatically at runtime.

Set `SIDEX_TS_BACKEND=tsserver` to force the tsserver route through
the same WASM component. Set `SIDEX_TS_RUNTIME=node` to select Node instead
of the default Bun runtime for tsserver. Without a backend override, auto mode falls back to tsserver
when TSRS fails or returns no navigation locations. The platform suppresses
the equivalent Node TypeScript language extension only after the WASM component
loads successfully. Other third-party extensions
retain their existing behavior. The command `sidex.typescript.restart` stops
the native language server; subsequent requests recreate it and replay open
documents.

## Desktop packaging

Tauri's before-build command runs `bun run build:desktop`. This builds the
frontend, stages the npm TypeScript runtime, copies built WASM components with
self-contained manifests, and stages pinned Bun 1.5.0 and TSRS 7.1.0-beta.tsrs5
runtimes for x64 and arm64 on the build platform. The application resolves
resources relative to its installed bundle instead of the build machine.
Every desktop build runs the Bun compatibility suite using the staged host
architecture executable before bundling.

Build the TypeScript WASM component first using the command above. Missing
required TypeScript resources fail the desktop build rather than silently
producing an installer with no language service.

After staging, run the actual packaged-runtime smoke test:

```sh
SIDEX_TEST_PACKAGED_RUNTIME=1 cargo test -p sidex-lsp --test packaged_tsserver --locked
```

## Implementation

- `crates/sidex-lsp/src/stdio_process.rs`: reusable stdio JSON-RPC transport
  with dedicated pipe workers, bounded response waiting, exact request IDs,
  timeout cancellation and child process cleanup.
- `crates/sidex-lsp/src/tsrs.rs`: TSRS LSP session, server capability checks,
  text snapshots, monotonically increasing document versions, open/change/close.
- `extensions-rust/typescript-language-extension/src/tsrs.rs`: SDK result
  conversion for TSRS hover, completion, locations, edits, symbols, signatures,
  diagnostics and additional provider types. Unsupported protocol operations
  are not disguised as successful edits.
- `extensions-rust/typescript-language-extension/src/syntax.rs`: version-pinned
  Oxc parser and semantic analysis (0.163.0), local outline and syntax diagnostics,
  UTF-8 byte span to UTF-16 editor position conversion. Arena memory is used
  only within an analysis invocation.
- Rust platform and Workbench: native provider routing, document synchronization
  for existing and newly opened models, version checks, serialized model updates,
  native diagnostic markers, and Node-independent bootstrap in preview mode.

## Validation

```sh
cargo test -p sidex-lsp --locked
SIDEX_TSRS_BINARY=/absolute/path/to/tsrs cargo test -p sidex-lsp --locked -- --include-ignored
cargo test --manifest-path extensions-rust/Cargo.toml -p typescript-language-extension
cargo build --manifest-path extensions-rust/Cargo.toml --release \
  --target wasm32-wasip2 -p typescript-language-extension
```

The real language-server tests cover initialization, hover after unsaved
changes, cross-file definition/references/rename, completion and type
diagnostics. Unit tests cover Unicode, CRLF, malformed framing, exact response
IDs, timed-out requests, syntax analysis and rename ranges.

## Format with Oxfmt

In a trusted local workspace, choose **Format Document With… → Oxfmt (SideX)**.
The desktop app bundles Oxfmt and Bun. It formats the open buffer, including
unsaved edits, without requiring a separately installed Oxc extension.

To use the bundled formatter for TypeScript, add the following to user or
workspace settings. Omit `oxc.fmt.configPath` to discover project configuration
automatically. Enable `editor.formatOnSave` only if you want to format on save.

```json
{
  "[typescript]": {
    "editor.defaultFormatter": "sidex.oxfmt",
    "editor.formatOnSave": true
  },
  "oxc.fmt.configPath": "~/.config/oxc/.oxfmtrc.json"
}
```

Use an existing file. Absolute paths, paths relative to the containing workspace
folder, `${workspaceFolder}`, `${fileDirname}`, `${userHome}` and `~/` are supported.
For a standalone file, relative paths start in its directory. An invalid path
produces a notification and leaves the buffer unchanged. To skip nested config
discovery, set `oxc.fmt.disableNestedConfig` to `true`.

If `editor.defaultFormatter` is `oxc.oxc-vscode`, an installed Oxc formatter
still takes priority. When it is unavailable for the file, SideX uses the
bundled formatter. Set `oxc.enable.oxfmt` to `false` to disable it.

### Check which configuration ran

In **Output → Window**, filter for `[SideX-Format]` after formatting a document,
formatting a selection, or saving with format on save enabled. Check `provider`
first. The entry includes the result, number of edits and elapsed time.

- `provider=sidex.oxfmt` uses the built-in formatter. Both `oxc.fmt.configPath`
  and `oxc.fmt.disableNestedConfig` can be set inside `[typescript]` or another
  language block. User settings files use only user configuration.
- `source=explicit` shows the resolved path passed to Oxfmt, even if that
  file is missing. `source=auto` shows the nearest Oxfmt configuration found
  by following its search order. `configPath=null` means no Oxfmt file was
  found. EditorConfig and formatter defaults may still apply.
- `provider=oxc.oxc-vscode` with `source=extension-setting` shows the setting
  sent to the installed extension. The extension resolves its own paths and
  does not return the file it loaded.

`applied` means the buffer changed. `unchanged` means there were no edits to
apply. `cancelled` includes results discarded after typing. For `failed`, see
the accompanying error notification. `skipped` means no provider was selected.

## Oxlint in the desktop editor

SideX runs the bundled Oxlint language server for open JavaScript, JSX,
TypeScript, TSX, Vue, Svelte and Astro files in trusted local workspace folders.
The editor checks the unsaved buffer and shows rule IDs and messages in the
editor and Problems panel alongside TypeScript diagnostics. Use Quick Fix
on a diagnostic to review and apply an edit to the current file.

The default settings are

```json
{
  "sidex.oxlint.enabled": true,
  "sidex.oxlint.run": "onType"
}
```

Set `sidex.oxlint.run` to `"onSave"` to check on open and save. Set
`sidex.oxlint.enabled` to `false` if another extension already runs Oxlint.
Each workspace folder has its own server. Configure rules in the project's
`.oxlintrc.json`, for example `{"rules":{"no-debugger":"error"}}`.
Saving a new configuration refreshes the diagnostics. The packaged server
uses SideX's Bun runtime and a matching native binding. No global CLI is required.

Run `cargo test -p sidex-lsp --test oxlint` after `bun install --frozen-lockfile`
to check real project rules and fixes, and `bun test tests/desktop/oxlint.test.mjs`
after the frontend build to check editor interactions.

## Remaining work

- End-to-end desktop smoke tests, including Linux/Windows/macOS and a packaged
  application without Node; the current native integration requires the
  executable and WASM component to be supplied separately.
- Full workspace/project-reference and multi-root coverage; currently the
  initial LSP session uses the first workspace root.
- Full completion item edits/auto-imports, snippets and completion resolve:
  the current WIT completion record cannot encode all these operations.
- Project-wide linting, additional code actions,
  semantic tokens and other features still required for complete parity.
- Extract the other WASM language servers onto the new transport, move
  long-running provider calls outside the global WASM runtime lock, and
  implement an editor-to-server cancellation channel. The transport itself
  has request timeouts; the Workbench discards canceled or stale results.
- Pin dependencies in the separate extension workspace lockfile, automate
  native binary/resource bundling, and only switch the default after
  qualification. The Release workflow currently checks out a different
  branch; changes to that workflow are intentionally not included.

Upstream references: [TSRS LSP](https://github.com/oxc-project/tsrs/blob/main/docs/LSP.md),
[TSRS compatibility](https://github.com/oxc-project/tsrs/blob/main/docs/COMPATIBILITY.md),
[Oxc parser](https://oxc.rs/docs/guide/usage/parser.html).
