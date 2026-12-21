# Extension Host API Coverage Report

> Generated: 2026-05-07
> Extension host: `src-tauri/extension-host/host.cjs`
> Rust API handler: `crates/sidex-extension-api/src/api.rs`

## Bun compatibility checks

Run `bun run test:bun` from the repository root. The declaration test reads
`src/vscode-dts/vscode.d.ts` and checks namespace members, class methods,
static members and enum keys against the loaded host. A passing surface test
does not verify signatures, instance properties, proposed APIs or UI behavior.

The behavioral tests cover command activation, CommonJS and ESM imports,
snippet construction, Unicode encoding, authentication account discovery,
virtual file access, terminal lifecycle, debug focus, save responses, and
notebook serialization and edits. The workbench handles text saves through
its text file service. Virtual file providers are scoped to the Bun host.
Cross-provider moves and copies are unsupported.

For manual smoke tests, load the Microsoft vscode-extension-samples examples
(checked at `ea85cf9019d7d777b666445e6988a712096e0cd9`) with the host.
Execute `extension.helloWorld`, write and read a `memfs:/hello.txt` resource,
activate the code actions sample, and execute
`notebook-serializer-sample.createJsonNotebook`. Check the initial JSON cell
in the host. Desktop rendering and kernel execution require separate checks.

## Historical estimates (2026-05-07)

| Category | Implemented | Partial | Stubs | Total | Coverage |
|----------|------------|---------|-------|-------|----------|
| Core types (Position, Range, etc.) | 110+ | 0 | 0 | 110+ | ~100% |
| `vscode.commands` | 4 | 0 | 0 | 4 | 100% |
| `vscode.workspace` | 12 | 2 | 8 | 22 | ~55% |
| `vscode.window` | 22 | 1 | 11 | 34 | ~65% |
| `vscode.languages` | 22 | 0 | 10 | 32 | ~69% |
| `vscode.env` | 14 | 0 | 1 | 15 | ~93% |
| `vscode.extensions` | 2 | 0 | 1 | 3 | ~67% |
| `vscode.tasks` | 5 | 0 | 0 | 5 | 100% |
| `vscode.debug` | 12 | 0 | 2 | 14 | ~86% |
| `vscode.authentication` | 3 | 0 | 0 | 3 | 100% |
| `vscode.l10n` | 1 | 0 | 2 | 3 | ~33% |
| `vscode.notebooks` | 1 | 0 | 3 | 4 | ~25% |
| `vscode.scm` | 1 | 0 | 2 | 3 | ~33% |
| `vscode.comments` | 1 | 0 | 0 | 1 | 100% |
| `vscode.tests` | 1 | 0 | 3 | 4 | ~25% |
| `vscode.chat` | 1 | 0 | 2 | 3 | ~33% |
| `vscode.lm` | 1 | 0 | 4 | 5 | ~20% |

## Critical Gaps (P0/P1)

### File Events
- `onDidCreateFiles`, `onDidDeleteFiles`, `onDidRenameFiles` — all `noopEvent`
- `onWillSaveTextDocument` — `noopEvent`
- Workspace folder changes are delivered when the host receives a folder delta.

### Terminal Events
- Host-created terminals emit open, show/focus and dispose events. UI-originated changes still need synchronization.

### Notebook APIs
- Host documents support open, change, save and close events. The editor state is local to the host. Desktop rendering, mixed text/notebook edits and untitled notebook saves remain incomplete.
- Notebook controller execution is a stub

### Language Model & Chat
- `vscode.lm.selectChatModels` returns `[]`
- `vscode.chat.createChatParticipant` is a stub
- `vscode.chat.registerChatSessionItemProvider` and `vscode.lm.registerChatModelProvider` are currently no-op registrations.
- The `openai.chatgpt` extension requests the `chatSessionsProvider` and `languageModelProxy` proposed APIs. SideX's desktop host does not implement those contracts end to end, so the proposals remain unavailable in a packaged build. Granting proposed-API permission alone does not implement these features; use an extension version that does not depend on them until the host supports them.

### Tab Groups
- `vscode.window.tabGroups` returns an empty stub

## Recommended Next Steps

1. **File events** — Connect the Rust file watcher to the extension host events
2. **Terminal events** — Synchronize focus and exit events from the desktop terminal.
3. **Notebook editors** — Bind host state to workbench editors and kernel execution.
