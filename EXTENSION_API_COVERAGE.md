# VS Code extension compatibility in SideX

Verified on macOS with Bun 1.5.0 on 2026-12-26. The desktop worker is
`src-tauri/extension-host/host.cjs`. Its workbench bridge is
`src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts`.

## What the tests exercise

Run `bun run test:release` for the regression suite. The API declaration test
compares exported names, methods and enum keys against the checked-in
`src/vscode-dts/vscode.d.ts`. A matching name alone says nothing about the
behavior of a method. The following tests exercise observable results.

| Area | Regression scenarios | Tests |
| --- | --- | --- |
| Activation | Case-insensitive lookup, concurrent dependencies, missing or cyclic dependencies, failure cleanup, reload, implicit activation and exports | [Dependencies](tests/release/extension-dependencies.test.mjs) |
| Worker | Start the actual Bun child over JSON IPC, add a workspace folder with a nested marker, activate ESM and CommonJS, run a command and shut down | [Worker IPC](tests/bun-migration/extension-worker-ipc.test.mjs) |
| Editor | Text editor commands, versioned edits, snippet application, selection, split-editor identity, rejection, UTF-16/CRLF, focus and transient messages | [Editor behavior](tests/release/extension-editor-behavior.test.mjs) |
| Workbench | Stable tab and group identity, change events, closing, vetoes and stale windows | [Tabs](tests/release/extension-tab-groups.test.mjs) |
| Files | Bulk edits, create/rename/delete participants, save participants, cancellation, errors and completion acknowledgements | [File events](tests/bun-migration/workspace-file-events.test.mjs) |
| Discovery | Glob patterns, exclusions, cancellation, nested and neighboring workspace roots | [File search](tests/release/extension-find-files.test.mjs) |
| Language features | Execute definition, type definition, declaration, implementation, reference, hover and completion commands through the editor registry | [Public commands](tests/release/extension-provider-commands.test.mjs) |
| Suggestions | Preserve insertion and replacement spans, snippets, edits and completion kinds when converting to Monaco | [Completions](tests/release/extension-completion-edits.test.mjs) |
| Resource identity | Compare against workbench URIs for Unicode, spaces, escaped characters, virtual resources and unsaved files | [URI parity](tests/release/extension-uri.test.mjs) |
| TypeScript | Locate SideX's bundled SDK when required, preserving extension-local module precedence | [SDK resolution](tests/release/extension-typescript-sdk.test.mjs) |

The WebSocket tests in [extension-host.test.mjs](tests/bun-migration/extension-host.test.mjs)
exercise the additional supervisor and network layer. They require permission to
listen on loopback. The IPC test runs independently of that permission.

## Installed extensions

Run only trusted packages. The script executes each supplied extension with
the user's OS permissions. It creates a temporary copy, a fresh profile and a
two-commit Git repository per process, then removes those temporary files.
No Marketplace download or extension source is included. Pass installed
extension directories, for example

```sh
bun tests/extension-smoke/installed.mjs ~/.vscode/extensions/huizhou.githd-2.5.7 ~/.vscode/extensions/pranaygp.vscode-css-peek-4.5.1
```

For Microsoft Python, pass the directory containing the extension's
`package.json`. The test needs Python 3 with `venv` on PATH and a build of
the extension that includes Jedi. It creates a temporary `.venv` without
pip and checks the interpreter returned to the debugger, language features
and the command sent to the terminal. It does not install packages or run
the terminal command.

The [runner](tests/extension-smoke/installed.mjs) loads the real extension
into the SideX host. A [test peer](tests/extension-smoke/worker.cjs) answers
workbench messages. These checks stop at the workbench boundary. They cannot
establish that a packaged window rendered the resulting UI. Other extension
IDs receive an activation check only.

| Extension and tested version | Result observed |
| --- | --- |
| Microsoft Python 2026.14.0 (source build on Linux) | Selected the project `.venv`, returned its interpreter for debugging and sent a run command using that executable. Jedi completed `greet` and found its definition. |
| GitHD 2.5.7 | View Line History on line 2 produced a virtual document containing both commits after the loading document changed. |
| Git Graph 1.30.0 | The view command generated webview HTML. |
| Partial Diff 1.4.6 | Marking and comparing two selections dispatched `vscode.diff`. |
| Path Intellisense 2.10.0 | After `./`, the candidate inserted `card` at the cursor. |
| Path Autocomplete 1.26.0 | After `./ca`, the candidate inserted `rd` without replacing `ca`. |
| CSS Peek 4.5.1 | Resolving an HTML class returned its definition in `site.css`. |
| TS Space Prompt 1.0.4 and Stylesheet Lens 1.0.5 | Registered completion and workspace symbol providers, and a CodeLens provider, respectively. |
| Color Highlight 2.8.0, Branch Diff 1.1.1, FileHeader 0.0.2 and ES JS Snippets 5.1.0 | Activation only. |

GitHD 2.5.7 returns early when the active line is zero. This also explains
why invoking its command on line 1 can produce no view. The host preserves
VS Code's zero-based selection coordinates.

## Remaining gaps

- **Installation and startup.** The desktop scan still filters specific extensions, including Copilot, Swift and built-in authentication providers. Installed Pylance is discoverable by default and can be excluded with `SIDEX_DISABLE_EXTENSION_IDS=ms-python.vscode-pylance`. See [desktop scan](src-tauri/src/commands/extension_platform.rs) and [registry](crates/sidex-extensions/src/registry.rs). Passing a directory directly to the smoke runner bypasses discovery.
- **Python.** [Discovery tests](tests/release/python-extension-discovery.test.mjs) use fixture extensions. The installed Python test uses Jedi and does not verify Pylance. The host reads user, workspace and folder settings for `python` and `python-envs`. Changes made through the shim's configuration update API stay in memory and can be replaced by the next workbench settings snapshot.
- **Terminal and debugger.** Desktop terminal focus, shell integration and exit events need end-to-end coverage. Debug focus tests do not validate launching external adapters or native dependencies on each OS.
- **Notebooks.** Host serialization and document edits have coverage. Desktop editor synchronization, kernel execution, mixed text and notebook edits and untitled saves remain incomplete.
- **Chat and language models.** The host does not supply a working language model or the full chat session and language model proxy proposals required by some extensions. Permission to use a proposed API alone cannot supply the implementation.
- **Other hosts and providers.** Web-only and remote extension hosts, native modules, authentication flows, provider-specific file systems and cross-provider moves require separate checks. File system watchers and user-initiated file operations have distinct event contracts.

## Additional manual checks

For manual smoke tests, load the Microsoft vscode-extension-samples examples
(checked at `ea85cf9019d7d777b666445e6988a712096e0cd9`) with the host.
Execute `extension.helloWorld`, write and read a `memfs:/hello.txt` resource,
activate the code actions sample, and execute
`notebook-serializer-sample.createJsonNotebook`. Check the initial JSON cell
in the host. Desktop rendering and kernel execution require separate checks.
