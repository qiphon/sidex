'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

function read(file) {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8'))));
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
}

// Rename in the same directory so a crash cannot truncate the previous state.
function write(file, values) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + crypto.randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(values)), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function memento(file) {
  let data = read(file);
  return {
    keys: () => [...data.keys()],
    get: (key, fallback) => data.has(key) ? data.get(key) : fallback,
    async update(key, value) {
      const next = read(file);
      if (value === undefined) next.delete(key);
      else next.set(key, JSON.parse(JSON.stringify(value)));
      write(file, next);
      data = next;
    },
  };
}

let keyPromise;
function getStorageKey() {
  if (keyPromise) return keyPromise;
  if (!process.send) return Promise.reject(new Error('Secret storage requires the native host'));
  keyPromise = new Promise((resolve, reject) => {
    function receive(msg) {
      if (msg?.type !== 'sidex:storage-key-result') return;
      clearTimeout(timer);
      process.off('message', receive);
      if (/^[a-f0-9]{64}$/.test(msg.key)) resolve(Buffer.from(msg.key, 'hex'));
      else reject(new Error('Extension secret storage unavailable'));
    }
    const timer = setTimeout(() => receive({ type: 'sidex:storage-key-result' }), 30000);
    process.on('message', receive);
    process.send({ type: 'sidex:storage-key' });
  }).catch(error => { keyPromise = undefined; throw error; });
  return keyPromise;
}

function secretStorage(file, extensionId, loadKey) {
  const listeners = new Set();
  function changed(key) {
    for (const listener of listeners) {
      try { listener({ key }); } catch { /* listeners cannot roll back a committed write */ }
    }
  }
  const aad = key => Buffer.from(JSON.stringify([extensionId, key]));
  return {
    async get(key) {
      const encoded = read(file).get(key);
      if (encoded === undefined) return undefined;
      const bytes = Buffer.from(encoded, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', await loadKey(), bytes.subarray(0, 12));
      decipher.setAAD(aad(key));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    },
    async store(key, value) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', await loadKey(), iv);
      cipher.setAAD(aad(key));
      const bytes = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      const data = read(file);
      data.set(key, Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64'));
      write(file, data);
      changed(key);
    },
    async delete(key) {
      const data = read(file);
      if (data.delete(key)) {
        write(file, data);
        changed(key);
      }
    },
    async keys() { return [...read(file).keys()]; },
    onDidChange(listener, thisArg, disposables) {
      const callback = listener.bind(thisArg);
      listeners.add(callback);
      const subscription = { dispose() { listeners.delete(callback); } };
      disposables?.push(subscription);
      return subscription;
    },
  };
}

function createStorage(id, workspaceId, folders, loadKey = getStorageKey) {
  id = id.toLowerCase();
  if (!/^[\w-][\w.-]*$/.test(id) || id.endsWith('.')) throw new Error('Invalid extension id');
  const root = process.env.SIDEX_GLOBAL_STORAGE_DIR || path.join(os.homedir(), '.sidex', 'data', 'User', 'globalStorage');
  const workspace = crypto.createHash('sha256').update(JSON.stringify(workspaceId || folders)).digest('hex');
  const local = path.join(path.dirname(root), 'workspaceStorage', workspace);
  const globalState = memento(path.join(root, '.state', id + '.json'));
  globalState.setKeysForSync = keys => write(path.join(root, '.sync', id + '.json'), new Map(keys.map(k => [k, true])));
  return {
    storagePath: path.join(local, id),
    globalStoragePath: path.join(root, id),
    globalState,
    workspaceState: memento(path.join(local, '.state', id + '.json')),
    secrets: secretStorage(path.join(root, '.secrets', id + '.json'), id, loadKey),
  };
}

module.exports = { createStorage };
