# Extension marketplace diagnostics

## Packaged application returns the SideX HTML shell

Tauri's production webview can use `tauri://localhost` or
`https://tauri.localhost`. Its hostname does not identify a Vite dev server.
Older builds used the hostname to choose `/api/gallery`, causing the
packaged frontend to serve its own `index.html` for the query.

The editor now normalizes that legacy endpoint to
`https://marketplace.siden.ai/api/gallery/extensionquery`. If the default
gateway fails, returns HTML, or returns invalid gallery JSON, the editor
tries the official Open VSX gallery adapter
`https://open-vsx.org/vscode/gallery/extensionquery`. Successful empty
results are not retried. A failed primary has a 60-second cooldown to
avoid retrying it on every keystroke. Custom gallery queries are not sent
to the public fallback.

## Read logs

Open **Output → Window** and filter for `[SideX-Marketplace]`. The first
entry identifies the configured and effective service URL, actual checked
out build commit and webview protocol. Query entries include the endpoint,
HTTP status, content type, duration, fallback reason and result count.
The Network output also records the native transport's effective URL.
Native logs additionally include byte counts. Request/response bodies
and query-string secrets are omitted from marketplace diagnostics.

## Rebuild the correct branch

The release workflow historically hardcoded `ref: fix-extension` in
its checkout step. As a result a run triggered by `fix-ts` could still
build the older `fix-extension` source. A repository maintainer must
remove that fixed ref (checkout the triggering commit by default), or
change it to the intended commit. Build the latest `fix-ts`, reinstall
the new artifact, and confirm the build commit in the startup log.

The repository's workflow policy requires the maintainer to change
workflow files separately. The normal marketplace fix does not modify
or deploy workflows.

## Regression test

```sh
npm run test:marketplace
npm run build
```

For desktop manual validation, search for an extension in the Marketplace
and open its details. Verify that the query log has an absolute HTTPS
endpoint, a JSON response, and an actual result count. If fallback is
active, search results are limited to extensions published on Open VSX.
