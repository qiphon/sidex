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

## First-open syntax highlighting

Search for `service=highlight-` to follow the initial theme and syntax pipeline: `highlight-theme-restore`, `highlight-theme-load`, `highlight-grammar-registration`, `highlight-oniguruma`, `highlight-grammar`, `highlight-palette`, `highlight-first-tokens`, and `highlight-model-tokens`. If asynchronous tokenization is enabled, `highlight-worker` and `highlight-worker-theme` report worker initialization and theme acknowledgment. A model may be initialized again when the final theme is published; this is expected. Workbench logs also include grammar counts, palette size and the first encoded token/foreground counts, without logging source text. A canceled model initialization may report `failed` when superseded by the final theme.

## Definition preview

SideX defaults `editor.definitionLinkOpensInPeek` to `true`, so Ctrl/Cmd-click opens the existing Peek Definition widget even for a single definition. F12 retains normal direct navigation; users can override the setting. The widget shows the file name, workspace-relative directory and read-only source preview. Click the title to open the file or press Escape to close the widget.

Search for `service=definition-` to trace `definition-lookup` (provider lookup), `definition-peek` (mouse gesture dispatch), `definition-preview` (resolved target model and range applied to the embedded editor), and `definition-open-target` (opening the actual editor). A superseded or closed preview reports `failed` and releases its model; no file paths, source code, or arbitrary error payloads are included in these events.

## Quick Open (Cmd/Ctrl+P)

Native file discovery (`quick-open-index`) obeys workspace ignore and safe directory-pruning settings and returns untruncated candidates. The workbench shares candidate discovery between keystrokes, invalidates its snapshot when files or ignore rules change, and applies its own fuzzy scorer before taking the top 512 results. Search the log for `quick-open-query`, `quick-open-rank`, and `quick-open-open` for the query, scoring, and editor-opening stages. Cancelled searches may report `failed`; logs do not include search text or file paths.
