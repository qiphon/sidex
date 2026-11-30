# TypeScript and Vue syntax highlighting

Syntax highlighting is provided by TextMate and Oniguruma in the workbench. It is independent of the Node extension host, tsserver, OXC language server and Vue language service. The packaged macOS WebView can use `tauri://localhost`, whose URL origin may be opaque (`null`); app asset and worker URLs must resolve against the full page URL instead.

The extension resource loader reads locally installed extension files through the registered Tauri file-system provider, not the DOM resource protocol. Bundled resources do not wait for gallery metadata. The main and background tokenizers use the same Oniguruma WASM asset, and an opaque custom-scheme origin uses incremental main-thread tokenization rather than relying on a module worker. The runtime logs `[SideX-TextMate]` when WASM initializes; malformed WASM and grammar load failures report their resource URL.

Offline builds include TypeScript/JavaScript, HTML, CSS and SCSS grammars, default color themes, and a Vue SFC fallback. The Vue grammar highlights HTML tags, interpolation, JS/TS/JSX/TSX script blocks and CSS/SCSS style blocks. Advanced Vue language intelligence and semantic tokens still require a compatible Vue language service.

## Verification

1. `npm run setup` and `npm run test:release` exercise custom protocol resolution, local extension resource routing, real TextMate tokens for TS/JS/Vue, and actual distinct foreground colors under Dark Modern.
2. `npm run build` verifies grammar, theme and WASM files in `dist/`.
3. Install the macOS artifact from the newest commit, open `.ts`, `.tsx` and `.vue` files, and inspect keyword/string/comment, HTML tags and CSS property colors. Check the Window log for `[SideX-TextMate] Oniguruma WASM loaded successfully`.

The VS Code legacy extension's “tsserver was deleted” error refers to the language-server runtime layout, not basic syntax coloring. It can still affect navigation, diagnostics and completion independently of this fix.
