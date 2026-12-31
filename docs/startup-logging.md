# Startup diagnostics

Search the application log (`sidex-navigation.log` in the Tauri application log directory in release builds) for `[Startup]`. Lifecycle records contain a fixed service name, state and duration in milliseconds:

```text
[Startup] service=ai-server-health state=starting elapsed_ms=0
[Startup] service=http state=ready elapsed_ms=2
[Startup] service=ai-server-health state=ready elapsed_ms=147
```

- `starting`: initialization has begun.
- `spawned`: an operating-system process has started, but protocol readiness is not confirmed yet.
- `ready`: initialization or the applicable handshake completed. A managed state store is ready when constructed; a worker or actual server has its own separate record.
- `failed`: initialization failed or a pending attempt was abandoned.

The application records native state stores, database initialization, shell integration, backup scheduling, frontend boot, workbench services, extension host listening and IPC readiness, extension providers, WASM components, language processes, MCP and DAP sessions, task and terminal processes, the local AI HTTP server and its health check and chat socket. Optional services are only logged when invoked/configured. A pricing scheduler's readiness does not establish the availability of the remote pricing provider.

Early native events are retained in a bounded buffer until persistent logging is installed. Frontend and child-process records are forwarded as allowlisted lifecycle metadata only; credentials, URLs, document content, environment variables and arbitrary error payloads are not part of this schema. In a browser-only session, frontend events remain in the console.

## Window startup and editor availability

On macOS, `macos-shell-path` measures login shell resolution before desktop setup. CLI launches with an inherited toolchain PATH skip this step. Check this span separately from `desktop-app`.

Three frontend milestones use elapsed milliseconds since the current WebView navigation. Compare their timestamps directly. Do not add them to the durations of overlapping spans.

| Milestone | What it records |
| --- | --- |
| `frontend-entry` | The entry module reached boot after loading its static dependencies. |
| `workbench-restored` | The workbench's layout and editor restoration promise completed, including windows with no open text files. |
| `first-text-editor` | The first animation frame requested after detecting an active editor with a text model. This can occur later if the window starts on the welcome page. |

The workbench can report `workbench` ready before layout restoration completes. The first text editor milestone observes no keystrokes. For an end-to-end typing check, run `bun test tests/desktop/startup.test.mjs` against a built frontend with Chromium. This test uses a simulated filesystem and a stalled language gallery. It waits for a typed character in the rendered editor.

## Workbench event loop

In the WebView console, filter for `[Startup] service=workbench-event-loop delay_ms=`. A timer runs every 200 ms during the first 15 seconds of workbench startup. A visible window reports a tick that arrives at least 100 ms late, including a delay spanning the last tick. Visibility changes reset the measurement. The number measures timer lateness and can include scheduling delays. It cannot identify which function ran or whether the native application stopped responding.

This diagnostic stays in the local console. It records no path, text or key value. The automatic scan scheduler uses activity events only to restart its quiet period and removes the listeners once its queue empties.

## First-open syntax highlighting

Search for `service=highlight-` to follow the initial theme and syntax pipeline: `highlight-theme-restore`, `highlight-theme-load`, `highlight-grammar-registration`, `highlight-oniguruma`, `highlight-grammar`, `highlight-palette`, `highlight-first-tokens`, and `highlight-model-tokens`. If asynchronous tokenization is enabled, `highlight-worker` and `highlight-worker-theme` report worker initialization and theme acknowledgment. A model may be initialized again when the final theme is published; this is expected. Workbench logs also include grammar counts, palette size and the first encoded token/foreground counts, without logging source text. A canceled model initialization may report `failed` when superseded by the final theme.

## Vue highlighting diagnostics

On the `fix-vue` branch, search `sidex-navigation.log` for `service=vue-highlight-`. Reopen a `.vue` file that contains template directives, a TypeScript script and a style block, without switching themes. The log captures the following stages:

| Stage suffix | What to check |
|---|---|
| `language`, `registration` | Vue language and grammar factories registered before or after extension discovery. |
| `model-language-mismatch` | A `.vue` model is using another language, including an explicit user association. |
| `read-vue`, `parse-vue` | Resource access and grammar parsing are separate stages; a read failure does not imply a parse failure. |
| `read-ts`, `parse-ts`, `read-html`, `parse-css`, etc. | Loading of individual embedded grammars, including TSX, JSX and SCSS. |
| `fallback` | Recovery using the bundled Vue grammar after a load error. |
| `grammar`, `palette`, `first-tokens` | Tokenizer creation, theme CSS publication and first nonempty encoded tokens. |
| `embedded-ts`, `embedded-css`, etc. | The tokenizer encountered the corresponding embedded language. |
| `model-waiting`, `model-no-support`, `model-too-large`, `model-initial-state` | Model is waiting on a lazy factory, lacks a tokenizer, exceeds its size limit, or failed to initialize a tokenizer. |
| `worker`, `main-thread` | Selected tokenizer path; worker failure causes models to recreate their tokenizer on the main thread. |
| `model-tokens`, `model-sample-multicolor`, `model-sample-single-color` | First token change applied to the actual model and the number of distinct foreground categories in its first changed-line sample. A single-color sample can be normal (for example a blank line or comment). |

For example, `read-vue failed` followed by `fallback ready` indicates resource recovery. If `grammar ready` occurs but `model-tokens` never becomes ready, investigate token application. Repeated `starting` events after extension discovery or theme changes represent a new tokenizer initialization. The normal console also reports token and foreground counts for the first sample. Persistent events contain only fixed stage names, status and elapsed milliseconds; they never contain document paths or contents.

## Definition preview

SideX defaults `editor.definitionLinkOpensInPeek` to `true`, so Ctrl/Cmd-click opens the existing Peek Definition widget even for a single definition. A module path in a JavaScript or TypeScript import opens the resolved file directly. F12 retains normal direct navigation; users can override the setting. The widget shows the file name, workspace-relative directory and read-only source preview. Click the title to open the file or press Escape to close the widget.

Search for `service=definition-` to trace `definition-lookup` (provider lookup), `definition-peek` (mouse gesture dispatch), `definition-preview` (resolved target model and range applied to the embedded editor), and `definition-open-target` (opening the actual editor). A superseded or closed preview reports `failed` and releases its model; no file paths, source code, or arbitrary error payloads are included in these events.

## Quick Open (Cmd/Ctrl+P)

Native file discovery (`quick-open-index`) obeys workspace ignore and safe directory-pruning settings and returns untruncated candidates. The workbench shares candidate discovery between keystrokes, invalidates its snapshot when files or ignore rules change, and applies its own fuzzy scorer before taking the top 512 results. Search the log for `quick-open-query`, `quick-open-rank`, and `quick-open-open` for the query, scoring, and editor-opening stages. Cancelled searches may report `failed`; logs do not include search text or file paths.

## Runtime errors

Open **SideX Settings → AI 自检 → 近期错误日志（当前窗口）**. Expand the list after reproducing the problem or click **刷新**. Filter by a Chinese label such as `权限`, an operation such as `file.write`, or a reason such as `timeout`. Each entry shows the most recent local time, the operation, a suggested check and a count. The list works without AI and keeps the last 100 groups until the window reloads.

In desktop release builds, search `sidex-navigation.log` for `[SideXError]` after a restart. For example:

```text
[SideXError] operation=file.write reason=permission
[SideXError] operation=extension.handshake reason=network
[SideXError] operation=update.actions reason=rate-limit
```

The first occurrence per operation and reason in a ten-second window is logged. Repeats increment only the in-window count. Compare the timestamp with nearby `[Startup]` and `[ExtPlatform]` events. A reason is a classification, not a confirmed root cause. Only fixed operation and reason labels are forwarded. These events do not include exception text, stacks, paths, URLs, terminal input or credentials and are excluded from AI analysis and exported self-check reports.
