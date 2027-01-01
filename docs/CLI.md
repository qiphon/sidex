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
sidex -r --wait ./src/main.ts
sidex --diff ./before.ts ./after.ts
sidex -w --merge ./current.ts ./incoming.ts ./base.ts ./result.ts
sidex --profile "Frontend" .
sidex --list-extensions --show-versions
sidex --install-extension ./tools.vsix
sidex --install-extension publisher.name
sidex --uninstall-extension publisher.name
sidex --uninstall-shell-command
```

`sidex PATH` opens a file or folder in a new window, even when SideX is already running. The shell returns immediately unless you use `--wait`. Use `-n` or `--new-window` to explicitly open an independent window, or `sidex -n` without a path for an empty window.

On macOS and Linux, the first regular window accepts these commands even after you open more windows. Explicit `-n` windows do not receive forwarded commands.

- `-r PATH` or `--reuse-window PATH` opens a file or switches folders in that window.
- `-a DIRECTORY` or `--add DIRECTORY` adds an existing folder to the workspace.
- `-g FILE:LINE[:COLUMN]` or `--goto FILE:LINE[:COLUMN]` opens a file at the specified position.

### Editing and waiting

- `-w` or `--wait` waits for the requested file, comparison or merge result to close. Closing an unrelated tab or moving the requested tab to another group leaves the command waiting. For a folder or an empty window the command waits for the window to close. A failed launch or an unexpected process exit returns a nonzero status.
- `-d` or `--diff LEFT RIGHT` opens a comparison of two existing files.
- `-m` or `--merge CURRENT INCOMING BASE RESULT` uses Git on PATH to merge three UTF-8 text files. SideX opens an editable draft with the base shown inside any conflict markers. Choose Current, Incoming or Both, then save the result explicitly and close the tab. The result can be a new file in an existing directory. SideX leaves unsaved edits to a previously open result untouched. With `--wait`, closing the entire window before the result tab confirms the save, discarding the draft or leaving unresolved conflict markers returns a nonzero status.
- `--profile NAME [PATH]` opens a separate window with the named workbench profile and creates the profile if needed. It cannot be combined with `--reuse-window`.

For a Git editor use `git -c core.editor="sidex -r --wait" commit`. Each invocation has its own completion receipt, so multiple tools can wait on separate editors in the same window.

### Extensions

`--list-extensions` lists user-installed extensions. Add `--show-versions` for versions. `--install-extension` accepts a local VSIX file or a marketplace ID. `--uninstall-extension` accepts an extension ID. These commands run without opening a desktop window. Reload existing windows to refresh the extension host.

### Platforms

If no window is accepting requests, these commands open the target in a new window. macOS also accepts system file-open events. Windows supports opening the initial target but does not yet support shell-command installation or running-instance forwarding.

CLI launch errors are written to stderr; workbench errors are written to the browser console with the `[SideX-CLI]` prefix. The local handoff uses an owner-only per-user mailbox and OS file lock, not a network listener. An acknowledgement indicates the request was queued, not that workspace switching succeeded.

Run `bun run test:editor-p0` for regression coverage. In a packaged macOS build, verify the install palette entry, open `sidex .` followed by `sidex ./src/main.ts` in separate windows, then check `sidex -r ./src/main.ts` and `sidex --add` in the first window.
