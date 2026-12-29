# SideX Shell Command

macOS: press `Cmd+Shift+P` and run **Shell Command: Install 'sidex' command in PATH**. SideX tries `/usr/local/bin/sidex`, falling back to `~/.local/bin/sidex` when that location is not writable. On Linux the user-level location is used. SideX does not overwrite unrelated commands or modify shell profiles. If necessary, add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile and reopen the terminal.

The app binary can also perform installation directly:

```sh
/Applications/SideX.app/Contents/MacOS/sidex --install-shell-command
sidex --help
sidex .
sidex /path/to/project
sidex ./src/main.ts
sidex -r ./src/main.ts
sidex -n ../another-project
sidex --add /path/to/another-project
sidex -a /path/to/another-project
sidex -g src/main.ts:12:4
sidex --uninstall-shell-command
```

`sidex PATH` opens a file or folder in a new window, even when SideX is already running. The shell returns immediately. Use `-n` or `--new-window` to explicitly open an independent window, or `sidex -n` without a path for an empty window.

On macOS and Linux, the first regular window accepts these commands even after you open more windows. Explicit `-n` windows do not receive forwarded commands.

- `-r PATH` or `--reuse-window PATH` opens a file or switches folders in that window.
- `-a DIRECTORY` or `--add DIRECTORY` adds an existing folder to the workspace.
- `-g FILE:LINE[:COLUMN]` or `--goto FILE:LINE[:COLUMN]` opens a file at the specified position.

If no window is accepting requests, these commands open the target in a new window. macOS also accepts system file-open events. Windows supports opening the initial target but does not yet support shell-command installation or running-instance forwarding.

CLI launch errors are written to stderr; workbench errors are written to the browser console with the `[SideX-CLI]` prefix. The local handoff uses an owner-only per-user mailbox and OS file lock, not a network listener. An acknowledgement indicates the request was queued, not that workspace switching succeeded.

Run `bun run test:editor-p0` for regression coverage. In a packaged macOS build, verify the install palette entry, open `sidex .` followed by `sidex ./src/main.ts` in separate windows, then check `sidex -r ./src/main.ts` and `sidex --add` in the first window.
