'use strict';

class FileSystemError extends Error {
  constructor(messageOrUri, code = 'Unknown') {
    super(typeof messageOrUri === 'object' && messageOrUri?.scheme ? messageOrUri.toString(true) : messageOrUri);
    this.code = code;
    // The workbench uses the provider code on the error name for IPC.
    this.name = code.replace(/^File/, 'Entry') + ' (FileSystemError)';
  }
  static FileExists(message) { return new FileSystemError(message, 'FileExists'); }
  static FileNotFound(message) { return new FileSystemError(message, 'FileNotFound'); }
  static FileNotADirectory(message) { return new FileSystemError(message, 'FileNotADirectory'); }
  static FileIsADirectory(message) { return new FileSystemError(message, 'FileIsADirectory'); }
  static NoPermissions(message) { return new FileSystemError(message, 'NoPermissions'); }
  static Unavailable(message) { return new FileSystemError(message, 'Unavailable'); }
}

function createNotebookTypes() {
  class NotebookRange {
    constructor(start, end) {
      if (start < 0) throw new Error('Illegal argument: start must be positive');
      if (end < 0) throw new Error('Illegal argument: end must be positive');
      this.start = Math.min(start, end);
      this.end = Math.max(start, end);
    }
    get isEmpty() { return this.start === this.end; }
    with({ start = this.start, end = this.end }) {
      return start === this.start && end === this.end ? this : new NotebookRange(start, end);
    }
  }

  const stdout = 'application/vnd.code.notebook.stdout';
  const stderr = 'application/vnd.code.notebook.stderr';
  const encoder = new TextEncoder();
  function normalizeMime(mime) {
    const match = /^(.+)\/(.+?)(;.+)?$/.exec(mime);
    if (!match) throw new Error('Invalid mime type: ' + mime);
    return match[1].toLowerCase() + '/' + match[2].toLowerCase() + (match[3] || '');
  }
  class NotebookCellOutputItem {
    constructor(data, mime) {
      this.data = data;
      this.mime = normalizeMime(mime);
    }
    static text(value, mime = 'text/plain') {
      return new NotebookCellOutputItem(encoder.encode(String(value)), mime);
    }
    static json(value, mime = 'text/x-json') {
      return NotebookCellOutputItem.text(JSON.stringify(value, undefined, '\t'), mime);
    }
    static stdout(value) { return NotebookCellOutputItem.text(value, stdout); }
    static stderr(value) { return NotebookCellOutputItem.text(value, stderr); }
    static error({ name, message, stack }) {
      return NotebookCellOutputItem.json({ name, message, stack }, 'application/vnd.code.notebook.error');
    }
  }
  class NotebookCellOutput {
    constructor(items, metadata) {
      const seen = new Set();
      const unique = items.filter(item => {
        const mime = normalizeMime(item.mime);
        if (mime === stdout || mime === stderr) return true;
        if (seen.has(mime)) return false;
        seen.add(mime);
        return true;
      });
      this.items = unique.length === items.length ? items : unique;
      this.id = require('node:crypto').randomUUID();
      this.metadata = metadata;
    }
  }
  class NotebookCellData {
    constructor(kind, value, languageId) {
      if (typeof kind !== 'number') throw new Error('Invalid NotebookCellData kind');
      if (typeof value !== 'string') throw new Error('Invalid NotebookCellData value');
      if (typeof languageId !== 'string') throw new Error('Invalid NotebookCellData languageId');
      Object.assign(this, { kind, value, languageId, outputs: [] });
    }
  }
  class NotebookData {
    constructor(cells) { this.cells = cells; }
  }
  class NotebookCellStatusBarItem {
    constructor(text, alignment) { Object.assign(this, { text, alignment }); }
  }
  return { NotebookRange, NotebookCellOutputItem, NotebookCellOutput, NotebookCellData, NotebookData, NotebookCellStatusBarItem };
}

class DocumentDropOrPasteEditKind {
  constructor(value) {
    this.value = value;
  }
  static Empty = new this('');
  static Text = new this('text');
  static TextUpdateImports = new this('text.updateImports');
  append(...parts) {
    return new DocumentDropOrPasteEditKind((this.value ? [this.value, ...parts] : parts).join('.'));
  }
  contains(other) {
    return this.value === other.value || other.value.startsWith(this.value + '.');
  }
  intersects(other) {
    return this.contains(other) || other.contains(this);
  }
}

class TaskGroup {
  constructor(id, label) {
    if (typeof id !== 'string') throw new Error('Illegal argument: name');
    this.id = id;
    this.label = label ?? id.charAt(0).toUpperCase() + id.slice(1);
    this.isDefault = undefined;
  }
  static from(id) {
    return [this.Build, this.Test, this.Clean, this.Rebuild].find(group => group.id === id);
  }
  static Build = new this('build');
  static Test = new this('test');
  static Clean = new this('clean');
  static Rebuild = new this('rebuild');
}

// Match the text file service's BOM and alternating-zero UTF-16 detection.
// A non-alternating NUL in the sample marks binary, not a lossy text file.
function detectEncoding(bytes) {
  const bom = bytes[0] * 256 + bytes[1];
  if (bom === 0xfffe) return 'utf16le';
  if (bom === 0xfeff) return 'utf16be';
  const sample = bytes.subarray(0, 512);
  const zero = sample.indexOf(0);
  if (zero < 0) return bom === 0xefbb && bytes[2] === 0xbf ? 'utf8bom' : undefined;
  const bigEndian = zero === 0;
  for (let i = 0; i < sample.length; i++) {
    if ((sample[i] === 0) !== (bigEndian ? i % 2 === 0 : i % 2 === 1)) {
      throw new Error('Cannot decode binary content');
    }
  }
  return bigEndian ? 'utf16be' : 'utf16le';
}

// Avoid loading legacy tables on startup or for ordinary UTF-8 documents.
let iconv;
function codecs() {
  if (!iconv) {
    const pkg = require('node:path').join(__dirname, 'runtime', process.platform + '-' + process.arch, 'iconv/iconv-lite-umd.cjs');
    iconv = require('node:fs').existsSync(pkg) ? require(pkg) : require('@vscode/iconv-lite-umd');
  }
  return iconv;
}

function install(api, host) {
  const { workspace, window, debug, EventEmitter, Uri, NotebookRange } = api;
  Object.assign(api, {
    TaskGroup,
    TimelineItem: class TimelineItem {
      constructor(labelOrUri, timestamp) {
        this.timestamp = timestamp;
        if (typeof labelOrUri === 'string') this.label = labelOrUri;
        else this.resourceUri = labelOrUri;
      }
    },
    TimelineTriggerKind: { Invoke: 1, Automatic: 2 },
    ChatRequestTurn: class ChatRequestTurn {
      constructor(prompt, command, references, participant, toolReferences) {
        Object.assign(this, { prompt, command, references, participant, toolReferences });
      }
    },
    ChatResponseTurn: class ChatResponseTurn {
      constructor(response, result, participant, command) {
        Object.assign(this, { response, result, participant, command });
      }
    },
    McpStdioServerDefinition: class McpStdioServerDefinition {
      constructor(label, command, args = [], env = {}, version) {
        Object.assign(this, { label, command, args, env, version });
      }
    },
    McpHttpServerDefinition: class McpHttpServerDefinition {
      constructor(label, uri, headers = {}, version) {
        Object.assign(this, { label, uri, headers, version });
      }
    },
    LanguageModelChatToolMode: { Auto: 1, Required: 2 },
    LanguageModelToolResult: class LanguageModelToolResult {
      constructor(content) { this.content = content; }
    },
    LanguageModelDataPart: class LanguageModelDataPart {
      constructor(data, mimeType) { Object.assign(this, { data, mimeType }); }
      static text(value, mimeType = 'text/plain') {
        return new LanguageModelDataPart(new TextEncoder().encode(value), mimeType);
      }
      static json(value, mime = 'text/x-json') {
        return LanguageModelDataPart.text(JSON.stringify(value, undefined, '\t'), mime);
      }
      static image(data, mimeType) { return new LanguageModelDataPart(data, mimeType); }
    },
    DocumentDropOrPasteEditKind,
    QuickPickItemKind: { Separator: -1, Default: 0 },
    InputBoxValidationSeverity: { Info: 1, Warning: 2, Error: 3 },
    SymbolTag: { Deprecated: 1 },
    SnippetTextEdit: class SnippetTextEdit {
      constructor(range, snippet) {
        Object.assign(this, { range, snippet });
      }
      static insert(position, snippet) {
        return new SnippetTextEdit(new api.Range(position, position), snippet);
      }
      static replace(range, snippet) {
        return new SnippetTextEdit(range, snippet);
      }
    },
    NotebookEdit: class NotebookEdit {
      constructor(range, newCells) {
        Object.assign(this, { range, newCells });
      }
      static replaceCells(range, cells) {
        return new NotebookEdit(range, cells);
      }
      static insertCells(index, cells) {
        return new NotebookEdit(new NotebookRange(index, index), cells);
      }
      static deleteCells(range) {
        return new NotebookEdit(range, []);
      }
      static updateCellMetadata(index, newCellMetadata) {
        return Object.assign(new NotebookEdit(new NotebookRange(index, index), []), { newCellMetadata });
      }
      static updateNotebookMetadata(newNotebookMetadata) {
        return Object.assign(new NotebookEdit(new NotebookRange(0, 0), []), { newNotebookMetadata });
      }
    },
    SemanticTokensEdit: class {
      constructor(start, deleteCount, data) {
        Object.assign(this, { start, deleteCount, data });
      }
    },
    SemanticTokensEdits: class {
      constructor(edits, resultId) {
        Object.assign(this, { edits, resultId });
      }
    },
    InlayHintLabelPart: class {
      constructor(value) {
        this.value = value;
      }
    },
    CallHierarchyIncomingCall: class {
      constructor(from, fromRanges) {
        Object.assign(this, { from, fromRanges });
      }
    },
    CallHierarchyOutgoingCall: class {
      constructor(to, fromRanges) {
        Object.assign(this, { to, fromRanges });
      }
    },
    DocumentDropEdit: class {
      constructor(insertText, title, kind) {
        Object.assign(this, { insertText, title, kind });
      }
    },
    DocumentPasteEdit: class {
      constructor(insertText, title, kind) {
        Object.assign(this, { insertText, title, kind });
      }
    },
    TerminalLink: class {
      constructor(startIndex, length, tooltip) {
        if (typeof startIndex !== 'number' || startIndex < 0) throw new Error('Illegal argument: startIndex');
        if (typeof length !== 'number' || length < 1) throw new Error('Illegal argument: length');
        if (tooltip !== undefined && typeof tooltip !== 'string') throw new Error('Illegal argument: tooltip');
        Object.assign(this, { startIndex, length, tooltip });
      }
    },
    TerminalProfile: class {
      constructor(options) {
        if (typeof options !== 'object') throw new Error('Illegal argument: options');
        this.options = options;
      }
    },
    DebugThread: class {
      constructor(session, threadId) {
        Object.assign(this, { session, threadId });
      }
    },
    DebugStackFrame: class {
      constructor(session, threadId, frameId) {
        Object.assign(this, { session, threadId, frameId });
      }
    },
    TestMessageStackFrame: class {
      constructor(label, uri, position) {
        Object.assign(this, { label, uri, position });
      }
    },
    TelemetryTrustedValue: class {
      constructor(value) {
        this.value = value;
        this.isTrustedTelemetryValue = true;
      }
    }
  });

  api.env.isAppPortable = !!process.env.VSCODE_PORTABLE;
  const stackChange = new EventEmitter();
  debug.activeStackItem = undefined;
  debug.onDidChangeActiveStackItem = stackChange.event;
  host.on('debugFocus', ({ session, threadId, frameId }) => {
    if (debug.activeDebugSession?.id === session?.id && session) session = debug.activeDebugSession;
    debug.activeStackItem = !session
      ? undefined
      : frameId == null
        ? new api.DebugThread(session, threadId)
        : new api.DebugStackFrame(session, threadId, frameId);
    stackChange.fire(debug.activeStackItem);
  });

  window.withScmProgress = task => window.withProgress({ location: api.ProgressLocation.SourceControl }, task);
  window.showWorkspaceFolderPick = async (options = {}) => {
    const items = (workspace.workspaceFolders ?? []).map(folder => ({
      label: folder.name,
      description: folder.uri.fsPath,
      folder
    }));
    return (await window.showQuickPick(items, { ...options, canPickMany: false }))?.folder;
  };

  function supportedEncoding(value) {
    if (typeof value !== 'string' || !value) return;
    const name = value.toLowerCase().replace(/[-_]/g, '');
    if (['utf8', 'utf8bom', 'utf16le', 'utf16be'].includes(name)) return name;
    if (!['hex', 'base64'].includes(name) && codecs().encodingExists(name)) return name;
  }
  const encoding = options => supportedEncoding(options?.encoding)
    ?? supportedEncoding(workspace.getConfiguration('files', options?.uri).get('encoding', 'utf8')) ?? 'utf8';
  workspace.encode = async (text, options) => {
    const name = encoding(options);
    switch (name) {
      case 'utf8bom':
        return new TextEncoder().encode('\ufeff' + text);
      case 'utf16be':
        return new Uint8Array(Buffer.from('\ufeff' + text, 'utf16le').swap16());
      case 'utf16le':
        return new Uint8Array(Buffer.from('\ufeff' + text, 'utf16le'));
      case 'utf8':
        return new TextEncoder().encode(text);
      default:
        return Uint8Array.from(codecs().encode(text, name));
    }
  };
  workspace.decode = async (bytes, options) => {
    const name = detectEncoding(bytes) ?? encoding(options);
    if (name === 'utf16be' || name === 'utf16le') {
      const buf = Buffer.from(bytes.subarray(0, bytes.length - (bytes.length % 2)));
      return (name === 'utf16be' ? buf.swap16() : buf).toString('utf16le').replace(/^\ufeff/, '');
    }
    if (name === 'utf8' || name === 'utf8bom') return new TextDecoder().decode(bytes);
    return codecs().decode(bytes, name);
  };

  function save(uri, saveAs) {
    return new Promise((resolve, reject) => {
      const requestId = ++host._reqId;
      const timer = setTimeout(() => {
        host._pendingRequests.delete(requestId);
        reject(new Error('Workbench save timed out'));
      }, 120000);
      host._pendingRequests.set(requestId, reply => {
        clearTimeout(timer);
        if (reply?.error) reject(new Error(reply.error));
        else resolve(reply?.uri ? Uri.parse(reply.uri) : undefined);
      });
      host.emit('event', { type: 'saveResource', requestId, windowId: host._contextStorage.windowId ?? host._activeWindowId, uri: uri.toString(), saveAs });
    });
  }
  workspace.save = uri => save(uri, false);
  workspace.saveAs = uri => save(uri, true);
  // TypeScript numeric enums support Enum[Enum.Member]. Keep reverse keys
  // out of Object.entries, which the completion kind bridge enumerates.
  for (const [name, value] of Object.entries(api)) {
    if (!/^[A-Z]/.test(name) || !value || typeof value !== 'object') continue;
    const members = Object.entries(value);
    if (!members.length || !members.every(([, item]) => typeof item === 'number')) continue;
    for (const [member, id] of members) {
      Object.defineProperty(value, id, { value: member, configurable: true, writable: true });
    }
  }
  installFileSystems(api, host);
  installNotebooks(api, host);
}

module.exports = { install, FileSystemError, createNotebookTypes, createLocalFileSystem, detectEncoding };
function asFileSystemError(error) {
  if (error instanceof FileSystemError) return error;
  const code = {
    ENOENT: 'FileNotFound', EEXIST: 'FileExists', ENOTDIR: 'FileNotADirectory',
    EISDIR: 'FileIsADirectory', EACCES: 'NoPermissions', EPERM: 'NoPermissions', EROFS: 'NoPermissions',
    EBUSY: 'Unavailable', ENOPRO: 'Unavailable'
  }[error?.code];
  return new FileSystemError(error?.message ?? String(error), code);
}

// A trash request must never degrade to unlink/rm. Keep paths out of source
// code and pass them to the platform's recycle service as data.
async function moveToTrash(file, directory) {
  const path = require('node:path');
  if (!path.isAbsolute(file) || path.resolve(file) === path.parse(file).root) throw FileSystemError.NoPermissions(file);
  let cmd, env;
  if (process.platform === 'darwin') {
    cmd = ['/usr/bin/osascript', '-l', 'JavaScript', '-e', [
      'ObjC.import("Foundation");',
      'function run(argv) {',
      '  const url = $.NSURL.fileURLWithPath(argv[0]);',
      '  if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, null, null)) throw Error("Trash unavailable");',
      '}'
    ].join('\n'), file];
  } else if (process.platform === 'win32') {
    const method = directory ? 'DeleteDirectory' : 'DeleteFile';
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    cmd = [path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; " +
      '[Microsoft.VisualBasic.FileIO.FileSystem]::' + method +
      "($env:SIDEX_TRASH_ITEM, 'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')"];
    env = { ...process.env, SIDEX_TRASH_ITEM: file };
  } else {
    cmd = ['/usr/bin/gio', 'trash', '--', file];
  }
  try {
    const task = Bun.spawn({ cmd, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    if (await task.exited === 0) return;
  } catch { /* Missing platform tools are not permission to delete. */ }
  throw FileSystemError.Unavailable('Unable to move item to trash');
}


function createLocalFileSystem() {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const fileType = stat => stat.isDirectory() ? 2 : stat.isFile() ? 1 : 0;
  async function stat(file) {
    let info = await fs.lstat(file);
    const link = info.isSymbolicLink();
    if (link) {
      try { info = await fs.stat(file); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return {
      type: fileType(info) | (link ? 64 : 0),
      ctime: info.ctimeMs,
      mtime: info.mtimeMs,
      size: info.size,
      permissions: (info.mode & 0o222) === 0 ? 1 : undefined
    };
  }
  async function transfer(source, target, options, copy) {
    const from = source.fsPath;
    const to = target.fsPath;
    await fs.lstat(from);
    if (from === to) return;
    if (!options?.overwrite) {
      try {
        await fs.lstat(to);
        throw FileSystemError.FileExists(target);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    await fs.mkdir(path.dirname(to), { recursive: true });
    if (copy) {
      await fs.cp(from, to, { recursive: true, force: !!options?.overwrite, errorOnExist: !options?.overwrite });
    } else {
      await fs.rename(from, to);
    }
  }
  return {
    stat: uri => stat(uri.fsPath),
    async readDirectory(uri) {
      const entries = await fs.readdir(uri.fsPath, { withFileTypes: true });
      return Promise.all(entries.map(async entry => {
        const type = entry.isSymbolicLink() ? (await stat(path.join(uri.fsPath, entry.name))).type : fileType(entry);
        return [entry.name, type];
      }));
    },
    async createDirectory(uri) { await fs.mkdir(uri.fsPath, { recursive: true }); },
    readFile: uri => fs.readFile(uri.fsPath),
    async writeFile(uri, bytes, options) {
      await fs.mkdir(path.dirname(uri.fsPath), { recursive: true });
      await fs.writeFile(uri.fsPath, bytes, { flag: options?.overwrite === false ? 'wx' : 'w' });
    },
    async delete(uri, options) {
      const file = uri.fsPath;
      const info = await fs.lstat(file);
      if (options?.useTrash) {
        if (info.isDirectory() && !options.recursive && (await fs.readdir(file)).length) {
          throw FileSystemError.NoPermissions('Directory is not empty');
        }
        return moveToTrash(file, info.isDirectory());
      }
      if (!info.isDirectory()) await fs.unlink(file);
      else if (options?.recursive) await fs.rm(file, { recursive: true });
      else await fs.rmdir(file);
    },
    copy: (src, dest, options) => transfer(src, dest, options, true),
    rename: (src, dest, options) => transfer(src, dest, options, false)
  };
}


function installNotebooks(api, host) {
  const { workspace, window, EventEmitter, NotebookRange, Uri } = api;
  const serializers = new Map();
  // A worker can serve multiple workbenches editing independent buffers of the same URI.
  const windows = new Map();
  function scope() {
    const id = host._contextStorage.windowId;
    if (!windows.has(id)) windows.set(id, { id, documents: new Map(), editors: new Map(), pending: new Map() });
    return windows.get(id);
  }
  host._forgetNotebookWindow = id => {
    const state = windows.get(id);
    if (!state) return;
    state.closed = true;
    for (const key of state.documents.keys()) closeNotebook(key, state);
    windows.delete(id);
  };
  let nextId = 0;
  function event(target, name) {
    const emitter = new EventEmitter();
    target[name] = emitter.event;
    return value => emitter.fire(value);
  }
  const closed = event(workspace, 'onDidCloseNotebookDocument');
  const opened = event(workspace, 'onDidOpenNotebookDocument');
  const changed = event(workspace, 'onDidChangeNotebookDocument');
  const willSave = event(workspace, 'onWillSaveNotebookDocument');
  const saved = event(workspace, 'onDidSaveNotebookDocument');
  const visible = event(window, 'onDidChangeVisibleNotebookEditors');
  const focused = event(window, 'onDidChangeActiveNotebookEditor');
  const selection = event(window, 'onDidChangeNotebookEditorSelection');
  const ranges = event(window, 'onDidChangeNotebookEditorVisibleRanges');
  Object.defineProperty(workspace, 'notebookDocuments', { enumerable: true, get: () => [...scope().documents.values()].map(entry => entry.doc) });
  Object.defineProperty(window, 'visibleNotebookEditors', { enumerable: true, get: () => [...scope().editors.values()] });
  Object.defineProperty(window, 'activeNotebookEditor', { enumerable: true, get: () => scope().active });

  workspace.registerNotebookSerializer = (type, serializer, options) => {
    if (serializers.has(type)) throw new Error('Duplicate notebook serializer: ' + type);
    const entry = { serializer, options };
    serializers.set(type, entry);
    return {
      dispose() {
        if (serializers.get(type) !== entry) return;
        serializers.delete(type);
        for (const state of windows.values()) {
          host._contextStorage.run(state.id, () => {
            for (const [key, { doc }] of state.documents) {
              if (doc.notebookType === type) closeNotebook(key, state);
            }
          });
        }
      }
    };
  };

  function closeCell(cell) {
    const key = cell.document.uri.toString();
    const stored = host._textDocuments.get(key);
    if (stored) stored.isClosed = true;
    host._textDocuments.delete(key);
    host._onDocumentCloseEvent.fire(cell.document);
  }

  function persistentMetadata(metadata, transient) {
    return Object.fromEntries(Object.entries(metadata).filter(([key]) => !transient?.[key]));
  }

  async function load(uri, type, data) {
    const state = scope();
    const key = uri.toString();
    const token = new api.CancellationTokenSource();
    let original;
    if (!data) {
      const entry = serializers.get(type);
      if (!entry) throw new Error('Missing notebook serializer: ' + type);
      original = await workspace.fs.readFile(uri);
      data = await entry.serializer.deserializeNotebook(Uint8Array.from(original), token.token);
      if (serializers.get(type) !== entry) throw new Error('Notebook serializer was disposed');
    }
    if (state.closed) throw new api.CancellationError();
    const cells = [];
    const doc = {
      uri,
      notebookType: type,
      version: 1,
      isDirty: false,
      isClosed: false,
      isUntitled: uri.scheme === 'untitled',
      metadata: data.metadata || {},
      get cellCount() {
        return cells.length;
      },
      cellAt(index) {
        if (!cells.length) throw new RangeError('Empty notebook');
        return cells[Math.max(0, Math.min(index | 0, cells.length - 1))];
      },
      getCells(range) {
        return cells.slice(range?.start, range?.end);
      },
      async save() {
        if (doc.isClosed) throw new Error('Notebook has been closed');
        const entry = serializers.get(type);
        if (!entry || doc.isUntitled || !original) return false;
        const waits = [];
        const beforeSave = doc.version;
        willSave({
          notebook: doc, token: token.token, reason: api.TextDocumentSaveReason.Manual,
          waitUntil(task) {
            if (Object.isFrozen(waits)) throw new Error('waitUntil must be called during save event dispatch');
            waits.push(task);
          }
        });
        Object.freeze(waits);
        const edits = await Promise.all(waits);
        if (doc.isClosed) return false;
        if (doc.version === beforeSave) {
          for (const edit of edits) {
            if (edit instanceof api.WorkspaceEdit && !await workspace.applyEdit(edit)) return false;
          }
        }
        const version = doc.version;
        const snapshot = new api.NotebookData(
          cells.map(cell => {
            const item = new api.NotebookCellData(cell.kind, cell.document.getText(), cell.document.languageId);
            item.metadata = persistentMetadata(cell.metadata, entry.options?.transientCellMetadata);
            item.outputs = entry.options?.transientOutputs ? [] : cell.outputs.slice();
            item.executionSummary = cell.executionSummary;
            return item;
          })
        );
        snapshot.metadata = persistentMetadata(doc.metadata, entry.options?.transientDocumentMetadata);
        const bytes = await entry.serializer.serializeNotebook(snapshot, token.token);
        if (!Buffer.from(original).equals(await workspace.fs.readFile(uri)) || doc.isClosed) return false;
        await workspace.fs.writeFile(uri, bytes);
        original = Uint8Array.from(bytes);
        doc.isDirty = version !== doc.version;
        saved(doc);
        return true;
      }
    };
    function makeCell(item) {
      const id = new Uri('vscode-notebook-cell', uri.authority, uri.path, '', String(++nextId)).toString();
      host._storeDocument(id, { notebookWindow: state.id ?? '', text: item.value, languageId: item.languageId, version: 1 });
      const document = host._makeDocumentProxy(id);
      document.notebook = doc;
      document.save = () => doc.save();
      host._onDocumentEvent.fire(document);
      return {
        get index() {
          return cells.indexOf(this);
        },
        notebook: doc,
        document,
        kind: item.kind,
        metadata: item.metadata || {},
        outputs: item.outputs || [],
        executionSummary: item.executionSummary
      };
    }
    cells.push(...data.cells.map(makeCell));
    state.documents.set(key, { doc, cells, makeCell, token });
    opened(doc);
    return doc;
  }

  function closeNotebook(key, state = scope()) {
    const { documents, editors } = state;
    const { doc, cells, token } = documents.get(key);
    documents.delete(key);
    doc.isClosed = true;
    token.cancel();
    token.dispose();
    for (const cell of cells) closeCell(cell);
    host._workbench?.closeNotebookEditor?.(editors.get(doc));
    if (editors.delete(doc)) visible([...editors.values()]);
    if (state.active?.document === doc) {
      state.active = undefined;
      focused(undefined);
    }
    closed(doc);
  }
  host._closeWorkbenchNotebook = key => {
    if (scope().documents.get(key)?.desktop) closeNotebook(key);
  };

  // Reuse the standard notebook document, events and cell document proxies for desktop executions.
  host._openWorkbenchNotebook = async (raw, type, data) => {
    const { documents } = scope();
    const uri = Uri.parse(raw);
    const entry = documents.get(uri.toString());
    if (entry?.doc.isDirty && !entry.desktop) throw new Error('Save notebook edits before executing');
    if (entry?.desktop && entry.cells.length === data.cells.length &&
        entry.cells.every((c, i) => c.document.getText() === data.cells[i].value && c.kind === data.cells[i].kind &&
          c.document.languageId === data.cells[i].languageId) && JSON.stringify(entry.doc.metadata) === JSON.stringify(data.metadata || {})) {
      return entry.doc;
    }
    if (entry) closeNotebook(uri.toString());
    const doc = await load(uri, type, data);
    const entryAfterLoad = documents.get(uri.toString());
    if (entryAfterLoad?.doc !== doc) throw new api.CancellationError();
    entryAfterLoad.desktop = true;
    show(doc, {});
    return doc;
  };
  function cellChanged(cell, data, dirty = true) {
    const notebook = cell.notebook;
    if (notebook.isClosed || cell.index < 0) return;
    if (dirty) notebook.isDirty = true;
    notebook.version++;
    changed({ notebook, contentChanges: [], cellChanges: [{ cell, ...data }] });
  }
  host._notebookOutputsChanged = cell => {
    const options = serializers.get(cell.notebook.notebookType)?.options;
    cellChanged(cell, { outputs: cell.outputs }, !options?.transientOutputs);
  };
  host._notebookExecutionChanged = cell => cellChanged(cell, { executionSummary: cell.executionSummary }, false);
  workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
    if (!document.notebook || !contentChanges.length) return;
    const entry = scope().documents.get(document.notebook.uri.toString());
    const cell = entry?.cells.find(item => item.document === document);
    if (cell) cellChanged(cell, { document });
  });

  workspace.openNotebookDocument = async (arg, content) => {
    if (typeof arg === 'string')
      return load(Uri.parse('untitled:/Untitled-' + ++nextId), arg, content || new api.NotebookData([]));
    const { documents, pending } = scope();
    const key = arg.toString();
    if (documents.has(key)) return documents.get(key).doc;
    if (pending.has(key)) return pending.get(key);
    const types = [...serializers.keys()];
    const matches = types.filter(type =>
      api.extensions.all.some(ext =>
        ext.packageJSON?.contributes?.notebooks?.some(
          n =>
            n.type === type &&
            n.selector?.some(
              s =>
                typeof s.filenamePattern === 'string' &&
                new Bun.Glob(s.filenamePattern).match(arg.path.split('/').pop())
            )
        )
      )
    );
    const type = types.length === 1 ? types[0] : matches.length === 1 ? matches[0] : undefined;
    if (!type) throw new Error('No unique notebook serializer for ' + key);
    pending.set(
      key,
      load(arg, type).finally(() => pending.delete(key))
    );
    return pending.get(key);
  };

  window.showNotebookDocument = async (doc, options = {}) => {
    const uri = doc.uri.toString();
    const state = scope();
    if (state.documents.get(uri)?.doc !== doc) throw new Error('Unknown notebook');
    if (host._workbenchCommands && doc.uri.scheme === 'file' && doc.uri.path.endsWith('.ipynb')) {
      const opened = await host._requestWorkbench('showNotebookDocument', { uri, options, windowId: state.id }, 120000);
      if (opened !== true || doc.isClosed) throw new Error('Notebook opening cancelled');
    }
    return show(doc, options);
  };
  function show(doc, options) {
    const state = scope();
    const { editors } = state;
    if (!editors.has(doc)) {
      let selections = [new NotebookRange(0, 0)];
      const editor = {
        notebook: doc,
        document: doc,
        viewColumn: options.viewColumn,
        visibleRanges: [new NotebookRange(0, doc.cellCount)],
        get selection() {
          return selections[0];
        },
        set selection(value) {
          this.selections = [value];
        },
        get selections() {
          return selections.slice();
        },
        set selections(value) {
          if (!Array.isArray(value) || !value.every(r => typeof r?.start === 'number' && typeof r.end === 'number')) {
            throw new Error('Illegal argument: selections');
          }
          selections = value.length ? value.slice() : [new NotebookRange(0, 0)];
          selection({ notebookEditor: this, selections: this.selections });
        },
        revealRange(range) {
          this.visibleRanges = [range];
          ranges({ notebookEditor: this, visibleRanges: this.visibleRanges });
        }
      };
      editors.set(doc, editor);
      visible(window.visibleNotebookEditors);
    }
    const editor = editors.get(doc);
    if (options.viewColumn !== undefined) editor.viewColumn = options.viewColumn;
    if (options.selections) editor.selections = options.selections;
    if (!options.preserveFocus && window.activeNotebookEditor !== editor) {
      state.active = editor;
      focused(editor);
    }
    return editor;
  }

  const applyText = workspace.applyEdit;
  workspace.applyEdit = async (edit, metadata) => {
    const { documents } = scope();
    const entries = edit?._edits || [];
    if (!entries.some(e => e.newCells)) return applyText(edit, metadata);
    if (!entries.every(e => e.newCells && documents.has(e.uri.toString()))) return false;
    const sizes = new Map();
    for (const e of entries) {
      const key = e.uri.toString();
      const size = sizes.get(key) ?? documents.get(key).cells.length;
      const { start, end } = e.range;
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end < start ||
        end > size ||
        (e.newCellMetadata && start >= size)
      )
        return false;
      sizes.set(key, size - (end - start) + e.newCells.length);
    }
    for (const e of entries) {
      const { doc, cells, makeCell } = documents.get(e.uri.toString());
      const { start, end } = e.range;
      const change = { notebook: doc, contentChanges: [], cellChanges: [] };
      if (e.newNotebookMetadata) change.metadata = doc.metadata = e.newNotebookMetadata;
      else if (e.newCellMetadata) {
        cells[start].metadata = e.newCellMetadata;
        change.cellChanges.push({ cell: cells[start], metadata: e.newCellMetadata });
      } else {
        const addedCells = e.newCells.map(makeCell);
        const removedCells = cells.splice(start, end - start, ...addedCells);
        for (const cell of removedCells) closeCell(cell);
        change.contentChanges.push({ range: e.range, addedCells, removedCells });
      }
      doc.version++;
      doc.isDirty = true;
      changed(change);
    }
    return true;
  };
  const saveText = workspace.save;
  workspace.save = async uri => {
    const entry = scope().documents.get(uri.toString());
    return entry ? ((await entry.doc.save()) ? uri : undefined) : saveText(uri);
  };
}

function installFileSystems({ workspace, FileSystemError, EventEmitter, FileChangeType }, host) {
  const providers = new Map();
  const writes = new Map();
  const watches = new Set();
  async function activate(scheme) {
    const event = 'onFileSystem:' + scheme;
    const owners = host._activationOwners().events.get(event) ?? [];
    const active = host._activationContext.getStore()?.id;
    await Promise.allSettled(owners.filter(id => id !== active).map(id => host._activateExtension(id)));
  }
  const dirname = uri => uri.with({ path: require('node:path').posix.dirname(uri.path) });
  async function mkdirp(provider, uri) {
    const missing = [];
    for (let dir = uri; dir.path && dir.path !== '/' && dir.path !== '.'; dir = dirname(dir)) {
      try {
        const info = await provider.stat(dir);
        if (!(info.type & 2)) throw FileSystemError.FileExists(dir);
        break;
      } catch (error) {
        if (asFileSystemError(error).code !== 'FileNotFound') throw error;
        missing.push(dir);
      }
    }
    for (const dir of missing.reverse()) await provider.createDirectory(dir);
  }
  const local = workspace.fs;
  const writable = scheme =>
    scheme === 'file' ? true : providers.has(scheme) ? !providers.get(scheme).options.isReadonly : undefined;
  workspace.registerFileSystemProvider = (scheme, provider, options = {}) => {
    if (scheme === 'file' || providers.has(scheme)) throw new Error('File system already registered: ' + scheme);
    const entry = { provider, options };
    providers.set(scheme, entry);
    for (const watch of watches) if (watch.scheme === scheme) watch.attach(entry);
    return {
      dispose() {
        if (providers.get(scheme) !== entry) return;
        providers.delete(scheme);
        for (const watch of watches) if (watch.scheme === scheme) watch.detach();
      }
    };
  };
  const watchFiles = workspace.createFileSystemWatcher;
  workspace.createFileSystemWatcher = (pattern, ignoreCreateEvents = false, ignoreChangeEvents = false, ignoreDeleteEvents = false) => {
    const flags = { ignoreCreateEvents, ignoreChangeEvents, ignoreDeleteEvents };
    const base = pattern.baseUri;
    if (typeof pattern === 'string' && host._contextStorage.workspaceInfo?.roots) {
      const roots = workspace.workspaceFolders ?? [];
      const args = [ignoreCreateEvents, ignoreChangeEvents, ignoreDeleteEvents];
      const children = roots.filter(folder => folder.uri.scheme !== 'file').map(folder =>
        workspace.createFileSystemWatcher({ baseUri: folder.uri, pattern }, ...args));
      if (roots.some(folder => folder.uri.scheme === 'file')) children.push(watchFiles(pattern, ...args));
      const create = new EventEmitter(), change = new EventEmitter(), remove = new EventEmitter();
      for (const child of children) {
        child.onDidCreate(uri => create.fire(uri));
        child.onDidChange(uri => change.fire(uri));
        child.onDidDelete(uri => remove.fire(uri));
      }
      return {
        ...flags, onDidCreate: create.event, onDidChange: change.event, onDidDelete: remove.event,
        dispose() {
          for (const child of children.splice(0)) child.dispose();
          create.dispose();
          change.dispose();
          remove.dispose();
        }
      };
    }
    if (!base || base.scheme === 'file') {
      return Object.assign(watchFiles(pattern, ignoreCreateEvents, ignoreChangeEvents, ignoreDeleteEvents), flags);
    }
    // Never map a virtual URI to an OS watch of a coincidentally named path.
    const create = new EventEmitter(), change = new EventEmitter(), remove = new EventEmitter();
    const recursive = pattern.pattern.includes('**') || pattern.pattern.includes('/');
    const excludes = workspace.getConfiguration('files', base).get('watcherExclude', {});
    let subscription, handle;
    const watch = {
      scheme: base.scheme,
      attach({ provider, options }) {
        if (!provider.watch || !provider.onDidChangeFile) return;
        const normalize = path => options.isCaseSensitive ? path : path.toLowerCase();
        const prefix = normalize(base.path.replace(/\/?$/, '/'));
        const glob = new Bun.Glob(normalize(pattern.pattern));
        subscription = provider.onDidChangeFile(events => {
          for (const { type, uri } of events) {
            if (uri.scheme !== base.scheme || uri.authority !== base.authority) continue;
            const path = normalize(uri.path);
            if (!path.startsWith(prefix) || !glob.match(path.slice(prefix.length))) continue;
            if (type === FileChangeType.Created && !ignoreCreateEvents) create.fire(uri);
            if (type === FileChangeType.Changed && !ignoreChangeEvents) change.fire(uri);
            if (type === FileChangeType.Deleted && !ignoreDeleteEvents) remove.fire(uri);
          }
        });
        handle = provider.watch(base, { recursive, excludes: Object.keys(excludes).filter(k => excludes[k]) });
      },
      detach() {
        subscription?.dispose();
        handle?.dispose();
        subscription = handle = undefined;
      }
    };
    watches.add(watch);
    if (providers.has(base.scheme)) watch.attach(providers.get(base.scheme));
    else void activate(base.scheme);
    return {
      ...flags, onDidCreate: create.event, onDidChange: change.event, onDidDelete: remove.event,
      dispose() {
        if (!watches.delete(watch)) return;
        watch.detach();
        create.dispose();
        change.dispose();
        remove.dispose();
      }
    };
  };
  async function transfer(source, destination, move, options) {
    for (const scheme of new Set([source.scheme, destination.scheme])) {
      if (scheme !== 'file' && !providers.has(scheme)) await activate(scheme);
      if (writable(scheme) === undefined) throw FileSystemError.Unavailable(scheme);
    }
    if (!writable(destination.scheme) || (move && !writable(source.scheme))) throw FileSystemError.NoPermissions();
    const path = require('node:path').posix;
    const isRoot = uri => {
      const normalized = path.normalize(uri.path).replace(/\/$/, '');
      if (!normalized || normalized === '.' || normalized === '..' || /^\/?[a-z]:$/i.test(normalized)) return true;
      if (uri.scheme !== 'file') return false;
      const native = require('node:path');
      const resolved = native.resolve(uri.fsPath);
      return resolved === native.parse(resolved).root;
    };
    if (move && isRoot(source)) throw FileSystemError.NoPermissions(source);
    if (isRoot(destination)) throw FileSystemError.NoPermissions(destination);
    const drive = uri => uri.scheme === 'file' ? local : providers.get(uri.scheme).provider;
    const from = drive(source), to = drive(destination);
    if (!to.rename || !to.delete || (move && !from.delete)) throw FileSystemError.Unavailable('Provider lacks file operations');
    const dest = destination.with({ path: path.normalize(destination.path).replace(/\/$/, '') });
    if (source.scheme === dest.scheme && source.authority === dest.authority) {
      const key = value => providers.get(source.scheme)?.options.isCaseSensitive ? value : value.toLowerCase();
      const relative = path.relative(key(source.path), key(dest.path));
      if (!relative) return;
      if (!relative.startsWith('../') && relative !== '..') throw FileSystemError.NoPermissions(dest);
    }
    async function infoIfPresent(uri, provider = to) {
      try { return await provider.stat(uri); }
      catch (error) {
        if (asFileSystemError(error).code !== 'FileNotFound') throw error;
      }
    }
    const sourceInfo = await from.stat(source);
    if (!options?.overwrite && await infoIfPresent(dest)) throw FileSystemError.FileExists(dest);
    const parent = dirname(dest);
    if (to === local) await local.createDirectory(parent);
    else await mkdirp(to, parent);
    const child = (dir, name) => dir.with({ path: path.join(dir.path, name) });
    async function clone(src, target, info, restore = false) {
      const reader = restore ? to : from;
      const writer = restore ? from : to;
      const existing = restore && await infoIfPresent(target, writer);
      if (existing && existing.type !== info.type) throw FileSystemError.FileExists(target);
      // Never dereference a provider's symlinks outside the tree or
      // materialize child paths containing traversal segments.
      if (info.type & 64) throw FileSystemError.Unavailable('Cannot transfer symbolic links');
      if (info.type & 2) {
        if (!existing) await writer.createDirectory(target);
        for (const [name] of await reader.readDirectory(src)) {
          if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\\\0]/.test(name) ||
              (process.platform === 'win32' && target.scheme === 'file' && name.includes(':'))) {
            throw FileSystemError.NoPermissions(src);
          }
          const item = child(src, name);
          await clone(item, child(target, name), await reader.stat(item), restore);
        }
      } else if (!existing) {
        const content = await reader.readFile(src);
        await writer.writeFile(target, Uint8Array.from(content), { create: true, overwrite: false });
      }
    }

    // Stage in the destination provider so publishing and restoring need
    // only a provider-local rename. The original survives a failed copy.
    const temp = child(parent, '.sidex-' + crypto.randomUUID());
    const backup = child(parent, '.sidex-' + crypto.randomUUID());
    const rename = (a, b) => to.rename(a, b, { overwrite: false });
    const remove = (provider, uri) => provider.delete(uri, { recursive: true });
    let saved = false, published = false;
    try {
      await clone(source, temp, sourceInfo);
      if (options?.overwrite && await infoIfPresent(dest)) {
        await rename(dest, backup);
        saved = true;
      }
      await rename(temp, dest);
      published = true;
      if (move) await remove(from, source);
    } catch (error) {
      try {
        if (published) await rename(dest, temp);
        if (saved) await rename(backup, dest);
        // Source deletion may have partially succeeded. Restore only the
        // missing children and retain the recovery copy if restoration fails.
        if (published) await clone(temp, source, sourceInfo, true);
        if (await infoIfPresent(temp)) await remove(to, temp);
      } catch (rollback) {
        throw FileSystemError.Unavailable('Transfer rollback failed at ' + temp.toString() + ': ' + rollback.message);
      }
      throw error;
    }
    if (saved) await remove(to, backup);
  }


  workspace.fs = { isWritableFileSystem: writable };
  for (const method of [
    'readDirectory',
    'readFile',
    'stat',
    'writeFile',
    'createDirectory',
    'rename',
    'copy',
    'delete'
  ]) {
    async function run(uri, args) {
      if ((method === 'rename' || method === 'copy') && args[0].scheme !== uri.scheme) {
        return transfer(uri, args[0], method === 'rename', args[1]);
      }
      if (uri.scheme === 'file') return local[method](uri, ...args);
      if (!providers.has(uri.scheme)) await activate(uri.scheme);
      const provider = providers.get(uri.scheme)?.provider;
      if (method === 'copy' && provider && !provider.copy) return transfer(uri, args[0], false, args[1]);
      if (!provider?.[method]) throw FileSystemError.Unavailable(uri.scheme + ': ' + method);
      if (!writable(uri.scheme) && !['readDirectory', 'readFile', 'stat'].includes(method))
        throw FileSystemError.NoPermissions(uri.scheme);
      if (method === 'createDirectory' && provider.stat) return mkdirp(provider, uri);
      if (method === 'writeFile') {
        if (provider.stat && provider.createDirectory) await mkdirp(provider, dirname(uri));
        args[1] = { create: true, overwrite: true };
      }
      // FileSystemProvider.delete has no trash contract. A provider that
      // ignores an extra useTrash flag would irreversibly erase the resource.
      if (method === 'delete' && args[0]?.useTrash) throw FileSystemError.Unavailable('Trash unavailable for ' + uri.scheme);
      if (method === 'delete') args[0] = { recursive: false, ...args[0] };
      if (method === 'rename' || method === 'copy') args[1] = { overwrite: false, ...args[1] };
      const result = await provider[method](uri, ...args);
      if (method === 'readFile') return Uint8Array.from(result);
      if (method === 'readDirectory') return result.slice();
      if (method === 'stat') return { ...result, permissions: writable(uri.scheme) ? result.permissions : 1 };
      return result;
    }
    workspace.fs[method] = async (uri, ...args) => {
      try {
        const target = method === 'writeFile' ? uri : method === 'copy' || method === 'rename' ? args[0] : undefined;
        if (!target) return await run(uri, args);
        // A second write to the same resource must not overtake a pending
        // provider call or inherit a previous request's error.
        const key = target.toString();
        const previous = writes.get(key);
        const next = previous ? previous.catch(() => {}).then(() => run(uri, args)) : run(uri, args);
        writes.set(key, next);
        try { return await next; }
        finally { if (writes.get(key) === next) writes.delete(key); }
      } catch (error) {
        throw asFileSystemError(error);
      }
    };
  }
}
