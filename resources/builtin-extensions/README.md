# Offline built-in language assets

TypeScript, JavaScript, HTML, CSS, SCSS and default theme assets are reused from the local Void reference checkout (commit `b3166e7`), which derives these files from VS Code. See `LICENSE-VS-Code.txt`. The Vue SFC grammar is a SideX-authored fallback embedding these grammars. Setup copies the assets into the generated extension catalog if absent, so a clean/offline build can color TS, TSX, JS, JSX and Vue without Node or a language server.
