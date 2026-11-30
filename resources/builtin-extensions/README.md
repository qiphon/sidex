# Offline built-in language assets

TypeScript and JavaScript TextMate grammar, configuration, snippets and manifests are reused from the local Void reference checkout (commit `b3166e7`), which derives these files from VS Code. See `LICENSE-VS-Code.txt`. The setup script copies these into the generated extension catalog if absent, so a clean/offline build can tokenize TS, TSX, JS and JSX without Node or a language server.
