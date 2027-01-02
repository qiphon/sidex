'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

// The supervisor supplies the data root. The workbench contributes identifiers,
// never absolute paths, and extensions cannot change the root via process.env.
function segment(value) {
  if (typeof value !== 'string' || !/^[a-z0-9_-][a-z0-9_.-]{0,199}$/i.test(value) ||
      value.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(value)) {
    throw new Error('Invalid extension storage identifier');
  }
  return value;
}

function directory(root, parts) {
  let dir = root;
  for (const part of [null, ...parts]) {
    if (part !== null) dir = path.join(dir, part);
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe extension storage directory');
  }
  return dir;
}

function read(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return new Map();
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe extension storage file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const values = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!values || Array.isArray(values) || typeof values !== 'object') throw new Error('Invalid extension storage');
    return new Map(Object.entries(values));
  } finally { fs.closeSync(fd); }
}

function createContextStorage(host) {
  const base = process.env.SIDEX_USER_DATA_DIR;
  const root = base && path.isAbsolute(base) ? path.resolve(base) : undefined;
  const windows = new Map();
  const current = new AsyncLocalStorage();
  const stores = new Map();
  const pending = new Set();
  let initialWindow;
  const focused = () => host._activeWindowId ?? initialWindow;
  const windowId = () => current.getStore() ?? focused();
  const context = () => windows.get(windowId()) ?? windows.get('');

  function storage(extensionId) {
    const id = segment(extensionId).toLowerCase();
    function parts(kind) {
      const scope = context();
      if (windowId() && !scope && root) throw new Error('Extension window is not initialized');
      const profile = scope?.isDefaultProfile === false ? ['profiles', segment(scope.profileId)] : [];
      if (kind === 'log') return ['logs', ...profile, 'extension-host'];
      if (kind === 'global') return ['User', ...profile, 'globalStorage'];
      if (scope?.workspaceId) return ['User', ...profile, 'workspaceStorage', segment(scope.workspaceId)];
    }
    function folder(kind) {
      const components = parts(kind);
      if (root && components) return directory(root, [...components, id]);
    }

    function memento(kind) {
      function store() {
        const components = parts(kind);
        const key = JSON.stringify([id, components ?? ['empty', current.getStore() ?? focused()]]);
        if (stores.has(key)) return stores.get(key);
        // Empty windows and standalone, unsupervised workers are memory only.
        // Never fall back to the workspace, installation folder or process cwd.
        const filename = root && components && (() =>
          path.join(directory(root, [...components, '.sidex-mementos']), id + '.json'));
        const entry = { values: filename ? read(filename()) : new Map(), filename, tail: Promise.resolve() };
        stores.set(key, entry);
        return entry;
      }
      return {
        keys: () => [...store().values.keys()],
        get(key, fallback) {
          const { values } = store();
          return values.has(key) ? values.get(key) : fallback;
        },
        update(key, value) {
          // Clone before returning, matching VS Code's JSON memento contract.
          const copy = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
          const state = store();
          if (copy === undefined) state.values.delete(key);
          else state.values.set(key, copy);
          if (!state.filename) return Promise.resolve();
          const snapshot = JSON.stringify(Object.fromEntries(state.values));
          const write = state.tail.then(async () => {
            const file = state.filename();
            const temp = file + '.' + randomUUID() + '.tmp';
            try {
              await fs.promises.writeFile(temp, snapshot, {flag:'wx', mode:0o600});
              await fs.promises.rename(temp, file);
            } finally {
              await fs.promises.unlink(temp).catch(() => {});
            }
          });
          state.tail = write.catch(() => {});
          pending.add(write);
          const cleanup = () => pending.delete(write);
          write.then(cleanup, cleanup);
          return write;
        },
        setKeysForSync() {}
      };
    }
    return { folder, globalState: memento('global'), workspaceState: memento('workspace') };
  }

  return {
    storage,
    flush: () => Promise.allSettled([...pending]),
    get profileId() {
      // Async callbacks can outlive their window. Never route them to the
      // default vault or a standalone host's unnamed window after disposal.
      const id = windowId() ?? '';
      const scope = windows.get(id);
      if (id && !scope) throw new Error('Extension window is not initialized');
      if (scope?.isDefaultProfile !== false) return undefined;
      if (typeof scope.profileId !== 'string' || !scope.profileId.trim()) {
        throw new Error('Extension profile is not initialized');
      }
      return scope.profileId;
    },
    get isTrusted() { return context()?.isTrusted === true; },
    get windowId() { return windowId() || undefined; },
    get workspaceChecks() { return context()?.workspaceChecks; },
    clearWorkspaceChecks() { for (const scope of windows.values()) scope.workspaceChecks.clear(); },
    get folders() { return context()?.folders ?? (windowId() ? [] : undefined); },
    get workspaceInfo() { return context()?.workspaceInfo; },
    initialize(params) {
      const windowId = params.windowId ?? host._activeWindowId ?? '';
      initialWindow ??= windowId;
      const previous = windows.get(windowId);
      const next = {
        workspaceChecks: previous?.workspaceChecks ?? new Map(),
        folders: params.workspaceFolders ?? previous?.folders ?? [],
        workspaceInfo: params.workspaceFolders ? {
          roots: params.workspaceRoots,
          names: params.workspaceFolderNames,
          name: params.workspaceName,
          file: params.workspaceFile,
          editable: params.workspaceFoldersEditable !== false
        } : previous?.workspaceInfo,
        workspaceId: params.workspaceFolders?.length || params.workspaceRoots?.length ? params.workspaceId : undefined,
        isTrusted: params.isTrusted === true,
        isDefaultProfile: params.isDefaultProfile,
        profileId: params.profileId
      };
      windows.set(windowId, next);
      if (windowId === focused() && previous && !previous.isTrusted && next.isTrusted) {
        host._onWorkspaceTrustGranted.fire();
      }
    },
    // Keep the initiating window for asynchronous callbacks even if another
    // window receives focus before the request completes.
    run(windowId, callback) { return current.run(windowId, callback); },
    forget(windowId) {
      windows.delete(windowId);
      if (initialWindow === windowId) initialWindow = windows.keys().next().value;
    }
  };
}

module.exports = { createContextStorage };
