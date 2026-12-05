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
