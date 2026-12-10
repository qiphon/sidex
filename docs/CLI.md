# SideX Shell Command

macOS: press `Cmd+Shift+P` and run **Shell Command: Install 'sidex' command in PATH**. SideX tries `/usr/local/bin/sidex`, falling back to `~/.local/bin/sidex` when that location is not writable. On Linux the user-level location is used. SideX does not overwrite unrelated commands or modify shell profiles. If necessary, add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile and reopen the terminal.

The app binary can also perform installation directly:

```sh
/Applications/SideX.app/Contents/MacOS/sidex --install-shell-command
sidex --help
sidex .
sidex /path/to/project
sidex -n ../another-project
sidex --add /path/to/another-project
sidex -a /path/to/another-project
sidex -g src/main.ts:12:4
sidex --uninstall-shell-command
```

`-n` or `--new-window` opens an independent window and immediately returns control to the calling shell. With no path it opens an empty window.

`--add` requires an existing directory. With a running editor on macOS/Linux, a subsequent invocation forwards the request to the current editor, preserving existing workspace folders for `--add`. With no running editor, it opens the requested folder. An ordinary directory argument opens that directory instead of adding it. macOS system file-open events are also accepted. Windows supports opening the initial target but does not yet support shell-command installation or running-instance forwarding.

CLI launch errors are written to stderr; workbench errors are written to the browser console with the `[SideX-CLI]` prefix. The local handoff uses an owner-only per-user mailbox and OS file lock, not a network listener. An acknowledgement indicates the request was queued, not that workspace switching succeeded.

Regression suite: `npm run test:editor-p0`. In a packaged macOS build, verify the install palette entry, `sidex .` with the app closed and running, and `sidex --add` with an existing single-folder and multi-root workspace.
