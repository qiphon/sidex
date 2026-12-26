# SideX desktop extension tests

Run the host and workbench bridge tests from the repository root with a current
Node.js release (22 or later for the built-in WebSocket client) and the frontend
dependencies installed.

```sh
npm run test:extensions
cargo test --locked -p sidex-extensions -p sidex-extension-api
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

- `lifecycle.test.cjs` forks the Node host. It exercises activation events,
  dependencies, restricted workspaces, enablement, CJS and ESM updates, URI
  arguments, authentication, language model providers and tools.
- `server.test.cjs` runs the WebSocket server and child host twice with temporary
  extension and storage directories. It emulates the native side of the key
  exchange. No live account or platform keychain is needed.
- `desktop-api.test.cjs` checks storage isolation, Webview defaults, provider
  cleanup, tree handles, dialogs, saving and encoding. Its namespace check uses
  the local declarations plus the six public chat and language model functions
  omitted from SideX's declarations for VS Code 1.110. It checks entry points
  only. Use the behavior tests for compatibility results.
- `languages.test.cjs` bundles the editor registries and bridge and exercises
  cancellation, selectors, edits, command results and hierarchy object identity.
- `tasks.test.cjs` uses actual child processes behind a test terminal adapter.
  `terminal-race.test.cjs` reorders native events around PTY startup and shutdown.
- `notebooks.test.cjs` exercises serializers, cell editing, lifecycle, saving
  and the restricted plain-text Webview. It does not start a notebook kernel.

## Desktop checks

Use an isolated test profile. Install the [browser fixture](fixtures/browser-only/README.md)
through the normal VSIX command. Verify that its command runs inside the worker
without Node globals, then restart SideX and repeat the command.

For a Node fixture, register a command and status item on startup. Write one value
each through `globalState`, `workspaceState` and `secrets`, then quit and reopen
the same workspace. All three should persist. Opening another workspace should
show only the global and secret values. An extension that only requests a language
not opened in this window should remain inactive, as should one with an unmet
dependency. Never use real credentials in the fixture.

In a trusted workspace, start a process task that exits with status 7, verify
the PID and exit status, then verify that `tasks.taskExecutions` no longer
contains the task. Repeat with a long-running process and terminate it.
Revoke trust and verify that new tasks are refused.
