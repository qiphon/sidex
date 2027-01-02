import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { apiCase } from '../vscode-api/case.mjs';

async function bounded(task, label, ms = 5000) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timeout waiting for ' + label)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

apiCase(['SecretStorage.store', 'SecretStorage.get', 'SecretStorage.keys', 'SecretStorage.delete', 'SecretStorage.onDidChange'],
'Real supervisor routes vault requests privately through parent pipes, isolates two windows and shuts down on EOF', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sidex-vault-test-'));
  const dir = join(root, 'plugins', 'vault');
  const value = 'fixture-vault-only\n令牌🔑';
  const sockets = [];
  let child, lines;
  let logs = '';
  try {
    mkdirSync(dir, { recursive: true });
    const command = 'fixture.vaultCheck';
    writeFileSync(join(dir, 'entry.cjs'), `
      const v = require('vscode');
      exports.activate = context => {
        const changes = [];
        const vault = context.secrets;
        let resume, delayed;
        context.subscriptions.push(vault.onDidChange(e => changes.push(e.key)));
        context.subscriptions.push(v.commands.registerCommand('${command}', async action => {
          if (action === 'defer') {
            delayed = new Promise(resolve => { resume = resolve; }).then(async () => {
              const results = await Promise.allSettled([
                vault.get('primary'), vault.store('leaked', 'bad'), vault.keys(), vault.delete('primary')
              ]);
              return results.map(result => result.status);
            });
            return true;
          }
          if (action === 'resume') { resume(); return delayed; }
          if (action === 'store') {
            await vault.store('primary', ${JSON.stringify(value)});
            return true;
          }
          if (action === 'reject') {
            try { await vault.store('locked', ${JSON.stringify(value)}); return false; }
            catch (error) { return /keyring unavailable/.test(error.message); }
          }
          if (action === 'delete') {
            await vault.delete('primary');
            return changes;
          }
          return { found: (await vault.get('primary')) === ${JSON.stringify(value)}, keys: await vault.keys() };
        }));
      };
    `);
    const manifest = { name: 'vault', publisher: 'fixture', version: '1.0.0', main: 'entry.cjs',
      activationEvents: ['*'], contributes: { commands: [{ command }] } };
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
    const init = join(root, 'init.json');
    writeFileSync(init, JSON.stringify({ extensions: [{
      identifier: { id: 'fixture.vault' }, extensionLocation: { scheme: 'file', path: dir }, packageJson: manifest
    }] }));
    child = spawn(process.execPath, [resolve('src-tauri/extension-host/server.cjs')], {
      cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: {
        ...process.env, SIDEX_INIT_DATA_FILE: init, SIDEX_SECRET_PIPE: '1', SIDEX_EXTENSIONS_DIR: join(root, 'plugins'),
        SIDEX_USER_DATA_DIR: join(root, 'data'), SIDEX_GLOBAL_STORAGE_DIR: join(root, 'global')
      }
    });
    child.stderr.on('data', data => { logs += data; });
    const exited = once(child, 'exit');
    lines = createInterface({ input: child.stdout });
    const [first] = await bounded(once(lines, 'line'), 'supervisor port');
    const { port } = JSON.parse(first);
    // Only the OS credential store is replaced. The actual Bun supervisor
    // and its forked extension worker communicate over the production pipes.
    const requests = [], profiles = new Map();
    lines.on('line', line => {
      const record = JSON.parse(line);
      requests.push(record);
      const { id, operation, key, profile } = record;
      if (!profiles.has(profile)) profiles.set(profile, new Map());
      const data = profiles.get(profile);
      const reply = { id, ok: key !== 'locked' };
      if (reply.ok) {
        switch (operation) {
          case 'get': reply.value = data.get(key) ?? null; break;
          case 'keys': reply.value = [...data.keys()]; break;
          case 'set': data.set(key, record.value); break;
          case 'delete': reply.value = data.delete(key); break;
          default: reply.ok = false;
        }
      }
      child.stdin.write(JSON.stringify(reply) + '\n');
    });
    const messages = [];
    async function connect(profileId) {
      const socket = new WebSocket('ws://127.0.0.1:' + port + '/');
      sockets.push(socket);
      let next = 0;
      const pending = new Map();
      socket.addEventListener('message', e => {
        const msg = JSON.parse(e.data);
        messages.push(e.data);
        if (!msg.type) pending.get(msg.id)?.(msg);
      });
      await bounded(new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = () => reject(Error('Failed to connect to supervisor'));
      }), 'websocket');
      async function rpc(type, params) {
        const id = ++next;
        const response = new Promise(resolve => pending.set(id, resolve));
        socket.send(JSON.stringify({ id, type, params }));
        const reply = await bounded(response, type);
        pending.delete(id);
        assert.equal(reply.error, undefined);
        return reply.result;
      }
      await rpc('initialize', { windowId: crypto.randomUUID(), workspaceFolders: [], profileId, isDefaultProfile: !profileId });
      return action => rpc('executeCommand', { command, args: [action] });
    }
    const one = await connect();
    const two = await connect('second');
    assert.equal(await one('store'), true);
    const [a, b] = await Promise.all([one('get'), two('get')]);
    assert.deepEqual(a, { found: true, keys: ['primary'] });
    assert.deepEqual(b, { found: false, keys: [] });
    // An async callback initiated in the private profile outlives its window.
    // Even when resumed by the default window it must never use that vault.
    assert.equal(await two('defer'), true);
    const closed = new Promise(resolve => sockets[1].addEventListener('close', resolve, { once: true }));
    sockets[1].close();
    await bounded(closed, 'profile window closure');
    assert.deepEqual(await one('resume'), Array(4).fill('rejected'));
    assert.equal(await one('reject'), true);
    assert.deepEqual(await one('delete'), ['primary', 'primary']);
    assert.deepEqual(await one('get'), { found: false, keys: [] });
    assert.equal(requests.length, 9);
    assert.equal(new Set(requests.map(m => m.id)).size, 9);
    assert.ok(requests.every(m => m.extension === 'fixture.vault'));
    assert.equal(requests[0].value, value);
    assert.equal(requests[0].profile, null);
    assert.equal(requests.filter(m => m.profile === 'second').length, 2);
    for (const socket of sockets) socket.close();
    child.stdin.end();
    assert.equal((await bounded(exited, 'supervisor shutdown'))[0], 0);
    assert.doesNotMatch(messages.join(''), /fixture-vault-only|sidex:secret/);
    assert.doesNotMatch(logs, /fixture-vault-only|sidex:secret/);
  } finally {
    for (const socket of sockets) socket.close();
    lines?.close();
    if (child && child.exitCode === null) child.kill();
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

apiCase(['SecretStorage.get'], 'Unknown or incomplete profiles cannot inherit the default vault', async () => {
  const { createContextStorage } = await import('../../src-tauri/extension-host/context-storage.cjs');
  const storage = createContextStorage({});
  storage.initialize({});
  const read = () => storage.profileId;
  assert.equal(read(), undefined);
  assert.throws(() => storage.run('closed', read), /window is not initialized/i);
  storage.initialize({ windowId: 'broken', isDefaultProfile: false });
  assert.throws(() => storage.run('broken', read), /profile is not initialized/i);
});
