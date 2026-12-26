# Browser-only extension smoke test

From this directory, package the fixture with `python3 -m zipfile -c /tmp/browser-only.vsix extension`.
Install the VSIX in SideX with **Extensions → Install from VSIX…**. The status bar
should show `Browser Worker: true`. This extension declares only a `browser` entry.

To verify execution across the two hosts, run this in a Node extension.

```js
const info = await vscode.commands.executeCommand('check.browser.info');
```

Expect `info.worker === true`, `info.self === 'object'` and both
`info.document` and `info.process` to equal `'undefined'`.
