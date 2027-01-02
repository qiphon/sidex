'use strict';

if (!process.versions.bun) throw new Error('SideX extension server requires Bun');

const http = require('http');
const path = require('path');
const fs = require('fs');
const { resolveExtensionEntry } = require('./extension-entry.cjs');
const os = require('os');
const crypto = require('crypto');
const cp = require('child_process');

// ── RFC 6455 WebSocket helpers (zero dependencies) ──────────────────────

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptKey(key) {
  return crypto
    .createHash('sha1')
    .update(key + WS_MAGIC)
    .digest('base64');
}

function decodeFrame(buf) {
  if (buf.length < 2) {
    return null;
  }
  const secondByte = buf[1];
  const masked = (secondByte & 0x80) !== 0;
  let payloadLen = secondByte & 0x7f;
  let offset = 2;
  if (payloadLen === 126) {
    if (buf.length < 4) {
      return null;
    }
    payloadLen = buf.readUInt16BE(2);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buf.length < 10) {
      return null;
    }
    payloadLen = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  let maskKey = null;
  if (masked) {
    if (buf.length < offset + 4) {
      return null;
    }
    maskKey = buf.slice(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + payloadLen) {
    return null;
  }
  const payload = buf.slice(offset, offset + payloadLen);
  if (maskKey) {
    for (let i = 0; i < payload.length; i++) {
      payload[i] ^= maskKey[i & 3];
    }
  }
  return { opcode: buf[0] & 0x0f, payload, totalLength: offset + payloadLen };
}

function encodeFrame(opcode, data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf-8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

// ── Constants (from Rust via env vars) ──────────────────────────────────

const SIDEX_DATA_DIR = path.join(os.homedir(), '.sidex');
const EXTENSIONS_DIR = process.env.SIDEX_EXTENSIONS_DIR || path.join(SIDEX_DATA_DIR, 'extensions');
const USER_DATA_DIR = process.env.SIDEX_USER_DATA_DIR || path.join(SIDEX_DATA_DIR, 'data');
const GLOBAL_STORAGE_DIR = process.env.SIDEX_GLOBAL_STORAGE_DIR || path.join(USER_DATA_DIR, 'User', 'globalStorage');

[EXTENSIONS_DIR, USER_DATA_DIR, GLOBAL_STORAGE_DIR].forEach((d) => {
  try {
    if (!fs.existsSync(d)) {
      fs.mkdirSync(d, { recursive: true });
    }
  } catch {
    // best-effort
  }
});

// ── Init data: prefer Rust-provided, fallback to self-built ─────────────

// Only a standalone host with explicitly supplied search paths can discover
// extensions. A missing or corrupt desktop catalog must never grant access.
const supervised = !!(process.env.SIDEX_SESSION_ID || process.env.SIDEX_INIT_DATA_FILE || process.env.SIDEX_INIT_DATA);
let rustInitData = null;
try {
  if (process.env.SIDEX_INIT_DATA_FILE) {
    const raw = fs.readFileSync(process.env.SIDEX_INIT_DATA_FILE, 'utf8');
    rustInitData = JSON.parse(raw);
    log(`received Rust-generated init data with ${(rustInitData.extensions || []).length} extensions`);
    try { fs.unlinkSync(process.env.SIDEX_INIT_DATA_FILE); } catch {}
  } else if (process.env.SIDEX_INIT_DATA) {
    rustInitData = JSON.parse(process.env.SIDEX_INIT_DATA);
    log(`received Rust-generated init data with ${(rustInitData.extensions || []).length} extensions`);
  }
} catch (e) {
  log(`failed to parse init data: ${e.message}`);
}

if (supervised && !Array.isArray(rustInitData?.extensions)) {
  log('desktop extension catalog unavailable; starting without extensions');
  rustInitData = { extensions: [] };
}

// ── Standalone extension search paths ──────────────────────────────────

function getExtensionSearchPaths() {
  if (process.env.SIDEX_EXTENSION_SEARCH_PATHS) {
    try {
      const parsed = JSON.parse(process.env.SIDEX_EXTENSION_SEARCH_PATHS);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter((p) => typeof p === 'string' && p.length > 0);
      }
    } catch (e) {
      log(`bad SIDEX_EXTENSION_SEARCH_PATHS: ${e.message}`);
    }
  }

  return [];
}

// ── Extension Host Process Management ───────────────────────────────────

class ExtensionHostManager {
  constructor() {
    this._sharedEntry = null;
    this._connectionToken = crypto.randomUUID();
  }

  get connectionToken() {
    return this._connectionToken;
  }

  getOrCreateSharedProcess(initData) {
    if (this._sharedEntry && this._sharedEntry.child.connected) {
      return this._sharedEntry;
    }
    if (this._sharedEntry) this._retireWorker(this._sharedEntry);

    const reconnectionToken = crypto.randomUUID();
    const initDataFile = path.join(os.tmpdir(), `sidex-host-${reconnectionToken}.json`);
    try {
      fs.writeFileSync(initDataFile, JSON.stringify(initData));
    } catch (e) {
      log(`failed to write host init data file: ${e.message}`);
    }

    const hostPath = path.join(__dirname, 'host.cjs');
    const bunShim = require('./bun-vscode-shim.cjs').prepareBunVscodeShim();
    const cleanup = () => {
      try { fs.unlinkSync(initDataFile); } catch {}
      if (bunShim) {
        try { fs.rmSync(bunShim.root, { recursive: true, force: true }); } catch {}
      }
    };
    let child;
    try {
      child = cp.fork(hostPath, ['--type=extensionHost'], {
      silent: true,
      execArgv: ['--no-install'], serialization: 'json',
      env: {
        ...process.env,
        VSCODE_HANDLES_UNCAUGHT_ERRORS: 'true',
        SIDEX_EXTENSION_HOST: 'true',
        SIDEX_SUPERVISOR_PID: String(process.pid),
        SIDEX_INIT_DATA_FILE: initDataFile,
        ...(bunShim ? {
          SIDEX_BUN_SHIM_DIR: bunShim.root,
          NODE_PATH: [bunShim.modules, process.env.NODE_PATH].filter(Boolean).join(path.delimiter),
        } : {}),
      },
      });
    } catch (error) {
      cleanup();
      throw error;
    }

    const sendHeartbeat = () => {
      if (!child.connected) return;
      try { child.send({ type: 'sidex:supervisor-heartbeat' }, () => {}); } catch {}
    };
    const heartbeat = setInterval(sendHeartbeat, 250);
    heartbeat.unref?.();
    const entry = { child, nextRequestId: 0, listeners: new Set(), cleanup: () => { clearInterval(heartbeat); cleanup(); } };
    this._sharedEntry = entry;

    child.once('disconnect', () => this._retireWorker(entry));
    child.on('exit', (code, signal) => {
      log(`ext-host process <${child.pid}> exited: code=${code} signal=${signal}`);
      this._retireWorker(entry);
    });

    child.on('error', (err) => {
      log(`ext-host process error: ${err.message}`);
      this._retireWorker(entry);
    });

    child.on('message', (msg) => {
      if (msg?.type === 'sidex:secret') {
        if (this._sharedEntry === entry && process.env.SIDEX_SECRET_PIPE === '1') {
          process.stdout.write(JSON.stringify(msg.request) + '\n');
        }
        return;
      }
      if (msg?.type === 'VSCODE_EXTHOST_IPC_READY') sendHeartbeat();
      for (const listener of entry.listeners) {
        try {
          listener(msg);
        } catch {}
      }
    });

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => log(`<${child.pid}> ${d.trimEnd()}`));
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => log(`<${child.pid}><stderr> ${d.trimEnd()}`));
    }

    log(`spawned shared ext-host process <${child.pid}>`);
    return entry;
  }

  _retireWorker(entry) {
    if (entry !== this._sharedEntry) return;
    this._sharedEntry = null;
    entry.cleanup();
    // A live WebSocket does not imply a live worker. Each window must
    // handshake again, including clients with no pending requests.
    for (const listener of entry.listeners) {
      listener({ type: 'sidex:worker-disconnected' });
    }
    entry.listeners.clear();
  }

  sendToHost(entry, msg) {
    if (this._sharedEntry !== entry) return;
    if (!entry.child.connected) return this._retireWorker(entry);
    try {
      entry.child.send(msg, error => {
        if (error) this._retireWorker(entry);
      });
    } catch {
      this._retireWorker(entry);
    }
  }

  async shutdown() {
    const entry = this._sharedEntry;
    this._sharedEntry = null;
    if (!entry) return;
    entry.listeners.clear();
    const child = entry.child;
    try {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise(resolve => {
        let timer;
        const finish = () => { clearTimeout(timer); child.removeListener('exit', finish); child.removeListener('error', finish); resolve(); };
        child.once('exit', finish);
        child.once('error', finish);
        timer = setTimeout(() => { try { child.kill(); } catch { finish(); } }, 4000);
        try {
          if (child.connected) child.send({ type: 'sidex:supervisor-shutdown' }, () => {});
          else child.kill();
        } catch { try { child.kill(); } catch { finish(); } }
      });
    } finally { entry.cleanup(); }
  }
}

// ── WebSocket Connection Handler ────────────────────────────────────────

const hostManager = new ExtensionHostManager();

function handleUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = acceptKey(key);
  const protocol = req.headers['sec-websocket-protocol'];
  const protocolHeader = protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : '';

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      protocolHeader +
      '\r\n',
  );

  const client = new ClientConnection(socket, req.url || '/');
  client.start();
}

class ClientConnection {
  constructor(socket, urlPath) {
    this._socket = socket;
    this._urlPath = urlPath;
    this._buffer = Buffer.alloc(0);
    this._disposed = false;
    this._messageListener = null;
    this._pendingClientIds = new Map();
  }

  start() {
    log('client connected');

    this._socket.on('data', (chunk) => this._onData(chunk));
    this._socket.on('close', () => this._onClose());
    this._socket.on('error', (err) => {
      log(`socket error: ${err.message}`);
      this._dispose();
    });

    this._performHandshake();
  }

  _performHandshake() {
    const initData = rustInitData || this._buildFallbackInitData();
    const extensions = initData.extensions || [];

    log(`handshake with ${extensions.length} extensions (source: ${rustInitData ? 'rust' : 'fallback'})`);

    const reconnectionToken = crypto.randomUUID();
    const connectionToken = hostManager.connectionToken;

    this._worker = hostManager.getOrCreateSharedProcess(initData);
    this._setupIPC();

    this._sendJson({
      type: 'sidex:handshake',
      connectionToken,
      reconnectionToken,
      extensionCount: extensions.length,
      extensions: extensions.map((extension) => {
        // Rust init data uses packageJson. The filesystem fallback uses packageJSON.
        const manifest = extension.packageJson ?? extension.packageJSON;
        const contributes = manifest?.contributes;
        const entries = contributes?.commands;
        const commands = manifest?.main || manifest?.browser
          ? (Array.isArray(entries) ? entries : [entries])
            .map(entry => entry?.command)
            .filter(command => typeof command === 'string' && command.length > 0)
          : [];
        return {
          id: extension.identifier?.id || extension.id || 'unknown',
          location: extension.extensionLocation?.path || extension.location?.path || '',
          name: manifest?.displayName || manifest?.name || extension.identifier?.id || '',
          version: manifest?.version || '0.0.0',
          activationEvents: manifest?.activationEvents || [],
          main: manifest?.main,
          browser: manifest?.browser,
          contributes: Object.keys(contributes || {}),
          commands,
        };
      }),
    });
  }

  _buildFallbackInitData() {
    const searchPaths = getExtensionSearchPaths();
    const extensions = scanExtensionsFallback(searchPaths);
    return {
      version: '1.93.0',
      commit: undefined,
      parentPid: process.pid,
      environment: {
        isExtensionDevelopmentDebug: false,
        appRoot: process.cwd(),
        appName: 'SideX',
        appHost: 'desktop',
        appUriScheme: 'sidex',
        appLanguage: 'en',
        extensionTelemetryLogResource: { scheme: 'file', path: '' },
        isExtensionTelemetryLoggingOnly: false,
        globalStorageHome: { scheme: 'file', path: GLOBAL_STORAGE_DIR },
        workspaceStorageHome: { scheme: 'file', path: path.join(USER_DATA_DIR, 'workspaceStorage') },
        extensionDevelopmentLocationURI: undefined,
        extensionTestsLocationURI: undefined,
      },
      workspace: undefined,
      remote: { isRemote: false, authority: undefined, connectionData: null },
      extensions,
      telemetryInfo: {
        sessionId: crypto.randomUUID(),
        machineId: crypto.randomUUID(),
        sqmId: crypto.randomUUID(),
        devDeviceId: crypto.randomUUID(),
        firstSessionDate: new Date().toISOString(),
        msftInternal: false,
      },
      logLevel: 2,
      loggers: [],
      logsLocation: { scheme: 'file', path: path.join(USER_DATA_DIR, 'logs') },
      autoStart: true,
      uiKind: 1,
    };
  }

  _setupIPC() {
    this._messageListener = (msg) => {
      if (msg?.type === 'sidex:worker-disconnected') {
        this._dispose();
        // Private close code consumed by the desktop reconnect handler.
        const code = Buffer.alloc(2);
        code.writeUInt16BE(4001);
        try { this._socket.end(encodeFrame(0x08, code)); }
        catch { this._socket.destroy(); }
        return;
      }
      if (msg && msg.type === 'VSCODE_EXTHOST_IPC_READY') {
        return;
      }

      // Async providers also return replies through host-event. Typed events
      // can have their own IDs (e.g. status bar items) unrelated to requests.
      if (msg?.type === 'sidex:host-event' && msg.event?.type) {
        if ((msg.event.type === 'terminalEnvironment' || msg.event.type === 'extensionClipboard' || msg.event.type === 'notebookRenderer') &&
            msg.event.windowId !== this._windowId) return;
        // Terminal launch data can include environment overrides and a shell
        // integration nonce. Keep it and subsequent PTY traffic in the owner.
        if (msg.event.terminalId && msg.event.windowId && msg.event.windowId !== this._windowId) return;
        // Panel contents and dirty state belong to the creating window, even
        // when an extension updates the panel from another window's callback.
        if (msg.event.panelId && msg.event.windowId && msg.event.windowId !== this._windowId) return;
        this._sendJson(msg.event);
        return;
      }
      const reply = msg?.type === 'sidex:host-event' ? msg.event : msg?.reply;
      if (reply && this._pendingClientIds.has(reply.id)) {
        const id = this._pendingClientIds.get(reply.id);
        this._pendingClientIds.delete(reply.id);
        this._sendJson({ ...reply, id });
      }
    };

    this._worker.listeners.add(this._messageListener);
  }

  _onData(chunk) {
    this._buffer = Buffer.concat([this._buffer, chunk]);
    while (!this._disposed) {
      const frame = decodeFrame(this._buffer);
      if (!frame) {
        break;
      }
      this._buffer = this._buffer.slice(frame.totalLength);

      if (frame.opcode === 0x08) {
        this._dispose();
        this._socket.write(encodeFrame(0x08, Buffer.alloc(0)));
        this._socket.end();
        return;
      }
      if (frame.opcode === 0x09) {
        this._socket.write(encodeFrame(0x0a, frame.payload));
        continue;
      }
      if (frame.opcode === 0x01) {
        this._handleTextMessage(frame.payload.toString('utf-8'));
      }
    }
  }

  _handleTextMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      log('bad JSON from client');
      return;
    }

    const { id, type, method, params } = msg;
    const handler = type || method;

    // A restored window shares live panels and watches with existing windows.
    // Each window receives native changes, but only the oldest connected one
    // forwards them. Set iteration automatically hands off when it disconnects.
    const listeners = this._worker.listeners;
    if ((handler === 'resetPanels' && listeners.size > 1) ||
        (handler === 'fileWatchEvent' && listeners.values().next().value !== this._messageListener)) {
      if (id !== undefined) { this._sendJson({ id, result: true }); }
      return;
    }

    switch (handler) {
      case 'ping':
        this._sendJson({ id, type: 'pong' });
        break;

      case 'initialize':
        this._handleInitialize(id, params);
        break;

      default:
        this._forwardToExtHost(id, msg);
        break;
    }
  }

  _handleInitialize(id, params) {
    this._windowId = typeof params?.windowId === 'string' ? params.windowId : undefined;
    this._forwardToExtHost(undefined, {
      type: 'initialize',
      params: {
        extensionPaths: getExtensionSearchPaths(),
        windowId: this._windowId,
        workspaceId: params?.workspaceId,
        appLanguage: params?.appLanguage,
        profileId: params?.profileId,
        isDefaultProfile: params?.isDefaultProfile,
        isTrusted: params?.isTrusted === true,
        environmentVariableCollections: Array.isArray(params?.environmentVariableCollections) ? params.environmentVariableCollections : [],
        workspaceFolders: Array.isArray(params?.workspaceFolders) ? params.workspaceFolders : [],
        workspaceRoots: Array.isArray(params?.workspaceRoots)
          ? params.workspaceRoots.map(({ uri, name }) => ({ uri, name })) : undefined,
        workspaceFolderNames: Array.isArray(params?.workspaceFolderNames)
          ? params.workspaceFolderNames.map(name => typeof name === 'string' ? name : undefined) : undefined,
        workspaceName: typeof params?.workspaceName === 'string' ? params.workspaceName : undefined,
        workspaceFile: typeof params?.workspaceFile === 'string' ? params.workspaceFile : undefined,
        workspaceFoldersEditable: params?.workspaceFoldersEditable !== false,
      },
    });

    this._sendJson({
      id,
      result: {
        capabilities: [
          'completionProvider',
          'hoverProvider',
          'definitionProvider',
          'referencesProvider',
          'documentSymbolProvider',
          'diagnostics',
          'commands',
          'codeActionProvider',
          'codeLensProvider',
          'formattingProvider',
          'signatureHelpProvider',
          'renameProvider',
          'documentHighlightProvider',
          'typeDefinitionProvider',
          'implementationProvider',
          'foldingRangeProvider',
          'inlayHintProvider',
        ],
        connectionToken: hostManager.connectionToken,
        pid: process.pid,
      },
    });
  }

  _forwardToExtHost(id, msg) {
    if (msg.type === 'sidex:secret-result') return;
    // Request numbers start at 1 in every window. Allocate them per worker
    // and translate back only in the socket that initiated the call.
    if (id !== undefined) {
      const workerId = ++this._worker.nextRequestId;
      this._pendingClientIds.set(workerId, id);
      msg = { ...msg, id: workerId };
    }
    hostManager.sendToHost(this._worker, { ...msg, sidexWindowId: this._windowId });
  }

  _sendJson(obj) {
    if (this._disposed) {
      return;
    }
    try {
      this._socket.write(encodeFrame(0x01, JSON.stringify(obj)));
    } catch {
      // best-effort
    }
  }

  _onClose() {
    log('client disconnected');
    this._dispose();
  }

  _dispose() {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    if (this._messageListener) {
      if (this._windowId && this._worker.child.connected) {
        this._forwardToExtHost(undefined, { type: 'disposeWorkspaceContext' });
      }
      this._worker.listeners.delete(this._messageListener);
      this._messageListener = null;
    }
    this._pendingClientIds.clear();
  }
}

// ── Fallback extension scanner (only used when Rust init data unavailable)

function scanExtensionsFallback(searchPaths) {
  const disableIds = new Set(
    (process.env.SIDEX_DISABLE_EXTENSION_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const byId = new Map();
  const versionWeight = (v) => {
    if (!v || typeof v !== 'string') {
      return [0];
    }
    return v.split(/[.-]/).map((p) => {
      const n = Number(p);
      return Number.isFinite(n) ? n : 0;
    });
  };
  const isVersionGreater = (a, b) => {
    const wa = versionWeight(a);
    const wb = versionWeight(b);
    const len = Math.max(wa.length, wb.length);
    for (let i = 0; i < len; i++) {
      const av = wa[i] || 0;
      const bv = wb[i] || 0;
      if (av > bv) {
        return true;
      }
      if (av < bv) {
        return false;
      }
    }
    return false;
  };

  for (const searchPath of searchPaths) {
    try {
      if (!fs.existsSync(searchPath)) {
        continue;
      }
      const entries = fs.readdirSync(searchPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const extDir = path.join(searchPath, entry.name);
        const pkgPath = path.join(extDir, 'package.json');
        if (!fs.existsSync(pkgPath)) {
          continue;
        }
        try {
          const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
          const entryPoint = raw.main || raw.browser;
          if (!entryPoint || typeof entryPoint !== 'string') {
            continue;
          }
          if (!resolveExtensionEntry(extDir, entryPoint)) {
            continue;
          }
          const publisher = raw.publisher || 'unknown';
          const name = raw.name || entry.name;
          const id = `${publisher}.${name}`;
          if (disableIds.has(id)) {
            continue;
          }
          const candidate = {
            identifier: { id, uuid: undefined },
            extensionLocation: { scheme: 'file', path: extDir, authority: '' },
            packageJSON: raw,
            isBuiltin: false,
            isUnderDevelopment: false,
            targetPlatform: 'undefined',
          };
          const existing = byId.get(id);
          if (!existing || isVersionGreater(raw.version, existing.packageJSON?.version)) {
            byId.set(id, candidate);
          }
        } catch (e) {
          log(`skip ${entry.name}: ${e.message}`);
        }
      }
    } catch (e) {
      log(`scan error ${searchPath}: ${e.message}`);
    }
  }
  return [...byId.values()];
}

// ── HTTP Server ─────────────────────────────────────────────────────────

function log(msg) {
  process.stderr.write(`[ext-host] ${msg}\n`);
}

async function main() {
  const started = Date.now();
  log('[Startup] service=extension-websocket state=starting elapsed_ms=0');

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        pid: process.pid,
        connectionToken: hostManager.connectionToken,
        sessionId: process.env.SIDEX_SESSION_ID || null,
        extensionCount: rustInitData ? (rustInitData.extensions || []).length : null,
      }),
    );
  });

  server.on('upgrade', (req, socket, _head) => {
    handleUpgrade(req, socket);
  });

  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    log(`[Startup] service=extension-websocket state=ready elapsed_ms=${Math.max(0, Date.now() - started)}`);
    process.stdout.write(JSON.stringify({ port, extensionCount: rustInitData?.extensions?.length ?? 0 }) + '\n');
    log(`listening on 127.0.0.1:${port} (session=${process.env.SIDEX_SESSION_ID || 'unknown'})`);
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('shutting down');
    server.close();
    try { await hostManager.shutdown(); }
    finally { process.exit(0); }
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  if (process.env.SIDEX_SECRET_PIPE === '1') {
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      try {
        const child = hostManager._sharedEntry?.child;
        if (child?.connected) child.send({ type: 'sidex:secret-result', result: JSON.parse(line) }, () => {});
      } catch { /* Never log secret data. The worker times out if disconnected. */ }
    });
  }
  process.stdin.resume();
  process.stdin.on('end', shutdown);
}

main().catch((err) => {
  log('[Startup] service=extension-websocket state=failed elapsed_ms=0');
  process.stderr.write(`[ext-host] fatal: ${err.stack || err}\n`);
  process.exit(1);
});
