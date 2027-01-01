'use strict';

class DocumentDropOrPasteEditKind {
  constructor(value) {
    this.value = value;
  }
  static Empty = new this('');
  static Text = new this('text');
  static TextUpdateImports = new this('text.updateImports');
  append(...parts) {
    return new DocumentDropOrPasteEditKind([this.value, ...parts].filter(Boolean).join('.'));
  }
  contains(other) {
    return !this.value || this.value === other.value || other.value.startsWith(this.value + '.');
  }
  intersects(other) {
    return this.contains(other) || other.contains(this);
  }
}

class TaskGroup {
  constructor(id) {
    this.id = id;
  }
  static Build = new this('build');
  static Test = new this('test');
  static Clean = new this('clean');
  static Rebuild = new this('rebuild');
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
      static json(value) { return LanguageModelDataPart.text(JSON.stringify(value), 'text/x-json'); }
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
        Object.assign(this, { startIndex, length, tooltip });
      }
    },
    TerminalProfile: class {
      constructor(options) {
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
    const items = workspace.workspaceFolders.map(folder => ({
      label: folder.name,
      description: folder.uri.fsPath,
      folder
    }));
    return (await window.showQuickPick(items, { ...options, canPickMany: false }))?.folder;
  };

  const encoding = options =>
    (options?.encoding || workspace.getConfiguration('files', options?.uri).get('encoding', 'utf8'))
      .toLowerCase()
      .replace(/-/g, '');
  workspace.encode = async (text, options) => {
    switch (encoding(options)) {
      case 'utf8bom':
        return new TextEncoder().encode('\ufeff' + text);
      case 'utf16be':
        return new Uint8Array(Buffer.from('\ufeff' + text, 'utf16le').swap16());
      case 'utf16le':
        return new Uint8Array(Buffer.from('\ufeff' + text, 'utf16le'));
      case 'latin1':
      case 'iso88591':
        return new Uint8Array(Buffer.from(text, 'latin1'));
      default:
        return new TextEncoder().encode(text);
    }
  };
  workspace.decode = async (bytes, options) => {
    const bom = bytes[0] * 256 + bytes[1];
    const name =
      bom === 0xfffe
        ? 'utf16le'
        : bom === 0xfeff
          ? 'utf16be'
          : bom === 0xefbb && bytes[2] === 191
            ? 'utf8'
            : encoding(options);
    if (name === 'utf16be' || name === 'utf16le') {
      const buf = Buffer.from(bytes.subarray(0, bytes.length - (bytes.length % 2)));
      return (name === 'utf16be' ? buf.swap16() : buf).toString('utf16le').replace(/^\ufeff/, '');
    }
    let decoder;
    try {
      decoder = new TextDecoder(name);
    } catch {
      decoder = new TextDecoder();
    }
    return decoder.decode(bytes);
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
      host.emit('event', { type: 'saveResource', requestId, windowId: host._activeWindowId, uri: uri.toString(), saveAs });
    });
  }
  workspace.save = uri => save(uri, false);
  workspace.saveAs = uri => save(uri, true);
  installFileSystems(api);
  installNotebooks(api, host);
}

module.exports = { install };

function installNotebooks(api, host) {
  const { workspace, window, EventEmitter, NotebookRange, Uri } = api;
  const serializers = new Map();
  const documents = new Map();
  const editors = new Map();
  const pending = new Map();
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
  Object.defineProperty(workspace, 'notebookDocuments', { enumerable: true, get: () => [...documents.values()].map(entry => entry.doc) });
  Object.defineProperty(window, 'visibleNotebookEditors', { enumerable: true, get: () => [...editors.values()] });
  window.activeNotebookEditor = undefined;

  workspace.registerNotebookSerializer = (type, serializer, options) => {
    if (serializers.has(type)) throw new Error('Duplicate notebook serializer: ' + type);
    const entry = { serializer, options };
    serializers.set(type, entry);
    return {
      dispose() {
        if (serializers.get(type) !== entry) return;
        serializers.delete(type);
        for (const [key, { doc }] of documents) {
          if (doc.notebookType !== type) continue;
          closeNotebook(key);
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

  async function load(uri, type, data) {
    const key = uri.toString();
    const token = new api.CancellationTokenSource();
    let original;
    if (!data) {
      if (!serializers.has(type)) throw new Error('Missing notebook serializer: ' + type);
      original = await workspace.fs.readFile(uri);
      data = await serializers.get(type).serializer.deserializeNotebook(Uint8Array.from(original), token.token);
    }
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
        return cells[Math.max(0, Math.min(index, cells.length - 1))];
      },
      getCells(range) {
        return cells.slice(range?.start, range?.end);
      },
      async save() {
        const entry = serializers.get(type);
        if (!entry || doc.isUntitled) return false;
        const waits = [];
        willSave({ notebook: doc, reason: api.TextDocumentSaveReason.Manual, waitUntil: task => waits.push(task) });
        for (const edit of await Promise.all(waits)) if (edit) await workspace.applyEdit(edit);
        const version = doc.version;
        const snapshot = new api.NotebookData(
          cells.map(cell => {
            const item = new api.NotebookCellData(cell.kind, cell.document.getText(), cell.document.languageId);
            item.metadata = cell.metadata;
            item.outputs = entry.options?.transientOutputs ? [] : cell.outputs;
            item.executionSummary = cell.executionSummary;
            return item;
          })
        );
        snapshot.metadata = doc.metadata;
        const bytes = await entry.serializer.serializeNotebook(snapshot, token.token);
        if (!Buffer.from(original).equals(await workspace.fs.readFile(uri))) return false;
        await workspace.fs.writeFile(uri, bytes);
        original = Uint8Array.from(bytes);
        doc.isDirty = version !== doc.version;
        saved(doc);
        return true;
      }
    };
    function makeCell(item) {
      const id = new Uri('vscode-notebook-cell', uri.authority, uri.path, '', String(++nextId)).toString();
      host._storeDocument(id, { text: item.value, languageId: item.languageId, version: 1 });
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
    documents.set(key, { doc, cells, makeCell });
    opened(doc);
    return doc;
  }

  function closeNotebook(key) {
    const { doc, cells } = documents.get(key);
    documents.delete(key);
    doc.isClosed = true;
    for (const cell of cells) closeCell(cell);
    if (editors.delete(doc)) visible(window.visibleNotebookEditors);
    if (window.activeNotebookEditor?.document === doc) {
      window.activeNotebookEditor = undefined;
      focused(undefined);
    }
    closed(doc);
  }
  host._closeWorkbenchNotebook = key => {
    if (documents.get(key)?.desktop) closeNotebook(key);
  };

  // Reuse the standard notebook document, events and cell document proxies for desktop executions.
  host._openWorkbenchNotebook = async (raw, type, data) => {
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
    documents.get(uri.toString()).desktop = true;
    await window.showNotebookDocument(doc);
    return doc;
  };
  host._notebookOutputsChanged = cell => {
    const notebook = cell.notebook;
    notebook.isDirty = true;
    notebook.version++;
    changed({ notebook, contentChanges: [], cellChanges: [{ cell, outputs: cell.outputs }] });
  };

  workspace.openNotebookDocument = async (arg, content) => {
    if (typeof arg === 'string')
      return load(Uri.parse('untitled:/Untitled-' + ++nextId), arg, content || new api.NotebookData([]));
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
    if (!documents.has(doc.uri.toString())) throw new Error('Unknown notebook');
    if (!editors.has(doc)) {
      let selections = [new NotebookRange(0, 0)];
      const editor = {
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
          selections = value.slice();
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
    if (options.selections) editor.selections = options.selections;
    if (!options.preserveFocus && window.activeNotebookEditor !== editor) {
      window.activeNotebookEditor = editor;
      focused(editor);
    }
    return editor;
  };

  const applyText = workspace.applyEdit;
  workspace.applyEdit = async edit => {
    const entries = edit?._edits || [];
    if (!entries.some(e => e.newCells)) return applyText(edit);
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
    const entry = documents.get(uri.toString());
    return entry ? ((await entry.doc.save()) ? uri : undefined) : saveText(uri);
  };
}

function installFileSystems({ workspace, FileSystemError }) {
  const providers = new Map();
  const local = workspace.fs;
  const writable = scheme =>
    scheme === 'file' ? true : providers.has(scheme) ? !providers.get(scheme).options.isReadonly : undefined;
  workspace.registerFileSystemProvider = (scheme, provider, options = {}) => {
    if (scheme === 'file' || providers.has(scheme)) throw new Error('File system already registered: ' + scheme);
    const entry = { provider, options };
    providers.set(scheme, entry);
    return {
      dispose() {
        if (providers.get(scheme) === entry) providers.delete(scheme);
      }
    };
  };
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
    workspace.fs[method] = async (uri, ...args) => {
      if ((method === 'rename' || method === 'copy') && args[0].scheme !== uri.scheme) {
        throw FileSystemError.Unavailable('Cross-provider operation: ' + method);
      }
      if (uri.scheme === 'file') return local[method](uri, ...args);
      const provider = providers.get(uri.scheme)?.provider;
      if (!provider?.[method]) throw FileSystemError.Unavailable(uri.scheme + ': ' + method);
      if (!writable(uri.scheme) && !['readDirectory', 'readFile', 'stat'].includes(method))
        throw FileSystemError.NoPermissions(uri.scheme);
      if (method === 'writeFile') args[1] = { create: true, overwrite: true };
      if (method === 'delete') args[0] = { recursive: false, ...args[0] };
      if (method === 'rename' || method === 'copy') args[1] = { overwrite: false, ...args[1] };
      return provider[method](uri, ...args);
    };
  }
}
