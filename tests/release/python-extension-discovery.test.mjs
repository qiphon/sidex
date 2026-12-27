import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { deadline, fixture, stopChild } from '../bun-migration/helpers.mjs';

for (const disabled of [false, true]) {
  test(`fallback Python discovery and language activation with Pylance ${disabled ? 'explicitly disabled' : 'installed'}`, async () => {
    const f = fixture('sidex-python-discovery-');
    let child, lines, socket;
    try {
      for (const name of ['python', 'vscode-pylance']) {
        f.write(`plugins/${name}/package.json`, JSON.stringify({
          publisher: 'ms-python', name, version: '1.0.0', main: './entry.cjs',
          activationEvents: ['onLanguage:python'],
        }));
        f.write(`plugins/${name}/entry.cjs`, 'exports.activate = () => {};');
      }
      const plugins = path.join(f.root, 'plugins');
      const env = {
        ...process.env, SIDEX_EXTENSION_SEARCH_PATHS: JSON.stringify([plugins]),
        SIDEX_EXTENSIONS_DIR: plugins, SIDEX_USER_DATA_DIR: f.root, SIDEX_GLOBAL_STORAGE_DIR: f.root,
      };
      delete env.SIDEX_INIT_DATA_FILE;
      delete env.SIDEX_INIT_DATA;
      if (disabled) env.SIDEX_DISABLE_EXTENSION_IDS = 'sample.other, ms-python.vscode-pylance ';
      else delete env.SIDEX_DISABLE_EXTENSION_IDS;
      child = spawn(process.execPath, ['--no-install', path.resolve('src-tauri/extension-host/server.cjs')], {
        cwd: f.root, env, stdio: ['pipe', 'pipe', 'inherit'],
      });
      lines = createInterface({ input: child.stdout });
      const [line] = await deadline(once(lines, 'line'), 'extension server port');
      socket = new WebSocket(`ws://127.0.0.1:${JSON.parse(line).port}/`);
      const [event] = await deadline(once(socket, 'message'), 'extension catalog');
      const expected = disabled ? ['ms-python.python'] : ['ms-python.python', 'ms-python.vscode-pylance'];
      expect(JSON.parse(event.data).extensions.map(ext => ext.id).sort()).toEqual(expected);

      const activated = new Set();
      const ready = new Promise(resolve => socket.addEventListener('message', ({ data }) => {
        const message = JSON.parse(data);
        if (message.type === 'extensionActivated') activated.add(message.extensionId);
        if (activated.size === expected.length) resolve();
      }));
      socket.send(JSON.stringify({
        id: 1, type: 'documentOpened',
        params: { uri: 'file:///workspace/main.py', languageId: 'python', version: 1, text: 'import os' },
      }));
      await deadline(ready, 'onLanguage:python');
      expect([...activated].sort()).toEqual(expected);
    } finally {
      socket?.close();
      lines?.close();
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.stdin.end();
        try { await deadline(closed, 'extension server shutdown', 5000); }
        finally { await stopChild(child); }
      }
      f.dispose();
    }
  }, 25000);
}
