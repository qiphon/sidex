'use strict';

const path = require('node:path');

// The desktop workbench has no native notebook editor yet. Keep models and
// serializers in the extension host. The panel only edits plain text.
function installNotebookApi(api, host, matchesGlob) {
  const { workspace, window, Uri, NotebookRange, EventEmitter } = api;
  const serializers = new Map();
  const documents = new Map();
  const pending = new Map();
  const cells = new Map();
  const models = new WeakMap();
  const editors = new Map();
  let active;
  let serial = 0;

  class NotebookEdit {
    constructor(range, newCells) {
      this.range = range;
      this.newCells = newCells;
    }
    static replaceCells(range, newCells) { return new NotebookEdit(range, newCells); }
    static insertCells(index, newCells) { return new NotebookEdit(new NotebookRange(index, index), newCells); }
    static deleteCells(range) { return new NotebookEdit(range, []); }
    static updateCellMetadata(index, newCellMetadata) {
      return Object.assign(NotebookEdit.insertCells(index, []), { newCellMetadata });
    }
    static updateNotebookMetadata(newNotebookMetadata) {
      return Object.assign(NotebookEdit.insertCells(0, []), { newNotebookMetadata });
    }
  }
  api.NotebookEdit = NotebookEdit;

  // Notebook edits are not part of WorkspaceEdit's map of text edits.
  api.WorkspaceEdit = class WorkspaceEdit extends api.WorkspaceEdit {
    _notebookEdits = [];
    set(uri, edits) {
      if (!edits) {
        this._notebookEdits = this._notebookEdits.filter(entry => entry.uri.toString() !== uri.toString());
        return super.set(uri, []);
      }
      const text = [];
      for (const entry of edits) {
        const edit = Array.isArray(entry) ? entry[0] : entry;
        if (edit && 'newCells' in edit) this._notebookEdits.push({ uri, edit });
        else text.push(edit);
      }
      if (text.length || !edits.length) super.set(uri, text);
    }
  };

  function event(target, key) {
    const emitter = new EventEmitter();
    target[key] = emitter.event;
    return value => emitter.fire(value);
  }
  const opened = event(workspace, 'onDidOpenNotebookDocument');
  const closed = event(workspace, 'onDidCloseNotebookDocument');
  const changed = event(workspace, 'onDidChangeNotebookDocument');
  const willSave = event(workspace, 'onWillSaveNotebookDocument');
  const saved = event(workspace, 'onDidSaveNotebookDocument');
  const visibleChanged = event(window, 'onDidChangeVisibleNotebookEditors');
  const activeChanged = event(window, 'onDidChangeActiveNotebookEditor');
  const selectionChanged = event(window, 'onDidChangeNotebookEditorSelection');
  const rangesChanged = event(window, 'onDidChangeNotebookEditorVisibleRanges');
  Object.defineProperty(workspace, 'notebookDocuments', { get: () => [...documents.values()] });
  Object.defineProperties(window, {
    activeNotebookEditor: { get: () => active },
    visibleNotebookEditors: { get: () => [...editors.values()].map(item => item.editor) },
  });

  workspace.registerNotebookSerializer = (type, serializer, options = {}) => {
    if (serializers.has(type)) throw new Error('Notebook serializer already registered: ' + type);
    const owner = host._currentActivatingExtension;
    serializers.set(type, { serializer, options });
    const registration = new api.Disposable(() => {
      owner?.registrations.delete(registration);
      serializers.delete(type);
    });
    owner?.registrations.add(registration);
    return registration;
  };

  function findType(uri) {
    for (const { manifest } of host._extensions.values()) {
      for (const notebook of manifest.contributes?.notebooks || []) {
        for (const selector of notebook.selector || []) {
          const pattern = selector.filenamePattern;
          const include = typeof pattern === 'string' ? pattern : pattern?.include;
          const matches = glob => glob && (matchesGlob(path.basename(uri.path), glob) || matchesGlob(uri.path, glob));
          if (matches(include) && !matches(pattern?.exclude)) return notebook.type;
        }
      }
    }
    throw new Error('No notebook contribution matches ' + uri.toString());
  }

  async function useSerializer(type, operation) {
    if (!serializers.has(type)) await host._checkActivationEvents('onNotebook:' + type);
    const entry = serializers.get(type);
    if (!entry) throw new Error('No notebook serializer registered for ' + type);
    const source = new api.CancellationTokenSource();
    try {
      return await operation(entry.serializer, source.token, entry.options);
    } finally {
      source.dispose();
    }
  }

  function persistentMetadata(value, transient) {
    return Object.fromEntries(Object.entries(value || {}).filter(([key]) => !transient?.[key]));
  }

  async function prepareSave(notebook) {
    const source = new api.CancellationTokenSource();
    const waits = [];
    const version = notebook.version;
    let dispatching = true;
    try {
      willSave({
        notebook, token: source.token, reason: api.TextDocumentSaveReason.Manual,
        waitUntil(value) {
          if (!dispatching) throw new Error('waitUntil must be called during event dispatch');
          waits.push(value);
        },
      });
      dispatching = false;
      const edits = await Promise.all(waits);
      if (notebook.version !== version || notebook.isClosed) return;
      for (const edit of edits) {
        if (edit instanceof api.WorkspaceEdit && !await workspace.applyEdit(edit)) throw new Error('Notebook save edit failed');
      }
    } finally {
      source.dispose();
    }
  }

  async function save(notebook, saveAs) {
    if (notebook.isClosed) return undefined;
    let uri = notebook.uri;
    if (notebook.isUntitled || saveAs) {
      const target = await window.showSaveDialog({ title: 'Save Notebook' });
      if (!target) return undefined;
      uri = typeof target === 'string' ? Uri.parse(target) : target;
    }
    if (uri.scheme !== 'file') throw new Error('Unsupported notebook destination: ' + uri.scheme);
    await prepareSave(notebook);
    if (notebook.isClosed) return undefined;
    const version = notebook.version;
    const bytes = await useSerializer(notebook.notebookType, (serializer, token, options) => {
      const data = new api.NotebookData(notebook.getCells().map(cell => {
        const doc = cell.document;
        const item = new api.NotebookCellData(cell.kind, doc.getText(), doc.languageId);
        item.metadata = persistentMetadata(cell.metadata, options.transientCellMetadata);
        item.outputs = options.transientOutputs ? [] : cell.outputs;
        item.executionSummary = cell.executionSummary;
        return item;
      }));
      data.metadata = persistentMetadata(notebook.metadata, options.transientDocumentMetadata);
      return serializer.serializeNotebook(data, token);
    });
    if (!(bytes instanceof Uint8Array)) throw new Error('Notebook serializer must return Uint8Array');
    const other = documents.get(uri.toString());
    if (other && other !== notebook) throw new Error('Notebook destination is already open');
    if (notebook.isClosed) return undefined;
    await workspace.fs.writeFile(uri, bytes);
    if (notebook.isUntitled) {
      documents.delete(notebook.uri.toString());
      notebook.uri = uri;
      notebook.isUntitled = false;
      documents.set(uri.toString(), notebook);
    }
    if (version === notebook.version && uri.toString() === notebook.uri.toString()) notebook.isDirty = false;
    saved(notebook);
    editors.get(notebook)?.updateStatus();
    return uri;
  }

  function validCell(item) {
    return (item?.kind === api.NotebookCellKind.Markup || item?.kind === api.NotebookCellKind.Code)
      && typeof item.value === 'string' && typeof item.languageId === 'string'
      && (item.outputs === undefined || Array.isArray(item.outputs));
  }

  function createCell(notebook, item, index) {
    const key = notebook.uri.with({ scheme: 'vscode-notebook-cell', fragment: 'cell-' + ++serial }).toString();
    host._handleDocumentOpened(0, { uri: key, text: item.value, languageId: item.languageId, version: 1 });
    const document = host._makeDocumentProxy(key);
    document.notebookType = notebook.notebookType;
    const cell = {
      index, notebook, kind: item.kind, metadata: item.metadata ?? {}, document,
      outputs: item.outputs ?? [], executionSummary: item.executionSummary,
    };
    cells.set(key, cell);
    return cell;
  }

  function removeCell(cell) {
    const key = cell.document.uri.toString();
    cell.index = -1;
    cell.document.isClosed = true;
    cells.delete(key);
    host._handleDocumentClosed(0, { uri: key });
  }

  async function open(uri, type, content) {
    const data = await useSerializer(type, async (serializer, token) => {
      if (uri.scheme === 'untitled') return content ?? new api.NotebookData([]);
      if (uri.scheme !== 'file') throw new Error('Unsupported notebook URI: ' + uri.scheme);
      return serializer.deserializeNotebook(await workspace.fs.readFile(uri), token);
    });
    if (!Array.isArray(data?.cells) || !data.cells.every(validCell)) {
      throw new Error('Invalid notebook data');
    }
    const items = [];
    const clamp = index => Math.max(0, Math.min(index, items.length));
    const notebook = {
      uri, notebookType: type, metadata: data.metadata ?? {}, version: 1,
      isClosed: false, isDirty: !!content, isUntitled: uri.scheme === 'untitled',
      get cellCount() { return items.length; },
      cellAt(index) {
        if (!items.length) throw new RangeError('Notebook has no cells');
        return items[Math.min(clamp(index), items.length - 1)];
      },
      getCells(range) {
        return range ? items.slice(clamp(range.start), clamp(range.end)) : items.slice();
      },
      _saveAs: force => save(notebook, force),
      async save() {
        if (!notebook.isDirty) return false;
        try { return !!(await save(notebook, false)); } catch { return false; }
      },
    };
    models.set(notebook, items);
    for (const [index, item] of data.cells.entries()) items.push(createCell(notebook, item, index));
    documents.set(uri.toString(), notebook);
    opened(notebook);
    return notebook;
  }

  workspace.openNotebookDocument = async (resource, content) => {
    const untitled = typeof resource === 'string';
    const uri = untitled ? Uri.from({ scheme: 'untitled', path: '/Untitled-' + ++serial }) : resource;
    const key = uri.toString();
    if (documents.has(key)) return documents.get(key);
    if (pending.has(key)) return pending.get(key);
    const operation = open(uri, untitled ? resource : findType(uri), content);
    pending.set(key, operation);
    try { return await operation; } finally { pending.delete(key); }
  };

  function updateText(cell, text, changes) {
    const { document } = cell;
    if (text === document.getText()) return;
    host._handleDocumentChanged(0, {
      uri: document.uri.toString(), version: document.version + 1, text,
      changes: changes ?? [{
        range: new api.Range(document.positionAt(0), document.positionAt(document.getText().length)),
        rangeOffset: 0, rangeLength: document.getText().length, text,
      }],
    });
  }

  function notifyChange(event) {
    const { notebook } = event;
    notebook.version++;
    notebook.isDirty = true;
    changed(event);
    editors.get(notebook)?.render();
  }

  const batches = new Map();
  workspace.onDidChangeTextDocument(({ document }) => {
    const cell = cells.get(document.uri.toString());
    if (!cell) return;
    const { notebook } = cell;
    document.notebookType = notebook.notebookType;
    cell.document = document;
    const batch = batches.get(notebook);
    if (batch) batch.set(cell, { ...batch.get(cell), cell, document });
    else notifyChange({ notebook, contentChanges: [], cellChanges: [{ cell, document }] });
  });

  // All ranges in one edit refer to the original model. Validate the entire
  // batch before opening/closing cells, then splice it from the end.
  function validate(batch) {
    const { notebook, edits, text } = batch;
    const replacements = [];
    if (notebook.isClosed) return false;
    const metadata = new Map();
    for (const edit of edits) {
      const { start, end } = edit.range ?? {};
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > notebook.cellCount
          || !Array.isArray(edit.newCells) || !edit.newCells.every(validCell)) return false;
      if (edit.newNotebookMetadata !== undefined) batch.metadata = edit.newNotebookMetadata;
      else if (edit.newCellMetadata !== undefined) {
        if (start === notebook.cellCount) return false;
        const cell = notebook.cellAt(start);
        metadata.set(cell, { cell, metadata: edit.newCellMetadata });
      } else if (start !== end || edit.newCells.length) replacements.push(edit);
    }
    let boundary = notebook.cellCount;
    replacements.reverse().sort((a, b) => b.range.start - a.range.start || b.range.end - a.range.end);
    for (const { range } of replacements) {
      if (range.end > boundary) return false;
      boundary = range.start;
      if (notebook.getCells(range).some(cell => text.has(cell) || metadata.has(cell))) return false;
    }
    for (const [cell, changes] of text) {
      let value = cell.document.getText();
      let limit = value.length;
      changes.reverse().sort((a, b) => b.rangeOffset - a.rangeOffset || b.rangeLength - a.rangeLength);
      for (const { rangeOffset, rangeLength, text } of changes) {
        if (rangeOffset < 0 || rangeLength < 0 || rangeOffset + rangeLength > limit) return false;
        value = value.slice(0, rangeOffset) + text + value.slice(rangeOffset + rangeLength);
        limit = rangeOffset;
      }
      batch.text.set(cell, { value, changes });
    }
    batch.replacements = replacements;
    batch.cellChanges = metadata;
    return true;
  }

  function applyBatch({ notebook, replacements, metadata, cellChanges, text }) {
    const items = models.get(notebook);
    const contentChanges = [];
    if (metadata !== undefined) notebook.metadata = metadata;
    for (const change of cellChanges.values()) change.cell.metadata = change.metadata;
    for (const { range, newCells } of replacements) {
      const addedCells = newCells.map((item, i) => createCell(notebook, item, range.start + i));
      const removedCells = items.splice(range.start, range.end - range.start, ...addedCells);
      removedCells.forEach(removeCell);
      contentChanges.push({ range, addedCells, removedCells });
    }
    items.forEach((cell, index) => cell.index = index);
    batches.set(notebook, cellChanges);
    try {
      for (const [cell, { value, changes }] of text) updateText(cell, value, changes);
    } finally {
      batches.delete(notebook);
    }
    if (metadata !== undefined || contentChanges.length || cellChanges.size) {
      notifyChange({ notebook, contentChanges, metadata, cellChanges: [...cellChanges.values()] });
    }
  }

  const applyTextEdit = workspace.applyEdit;
  workspace.applyEdit = async (edit, options) => {
    const plans = new Map();
    function plan(notebook) {
      if (!plans.has(notebook)) plans.set(notebook, { notebook, edits: [], text: new Map() });
      return plans.get(notebook);
    }
    for (const entry of edit?._notebookEdits ?? []) {
      let notebook = documents.get(entry.uri.toString());
      if (!notebook && entry.uri.scheme === 'file') {
        try { notebook = await workspace.openNotebookDocument(entry.uri); } catch { return false; }
      }
      if (!notebook || notebook.isClosed) return false;
      plan(notebook).edits.push(entry.edit);
    }
    // Virtual cell documents never go through the workbench's file editor.
    const ordinary = [];
    for (const entry of edit?._edits ?? []) {
      if (entry.uri?.scheme !== 'vscode-notebook-cell') {
        ordinary.push(entry);
        continue;
      }
      const cell = cells.get(entry.uri.toString());
      const { range, newText } = entry;
      if (!cell || !range || typeof newText !== 'string') return false;
      for (const pos of [range.start, range.end]) {
        if (!Number.isInteger(pos?.line) || !Number.isInteger(pos.character) || pos.line < 0 || pos.character < 0
            || pos.line >= cell.document.lineCount || pos.character > cell.document.lineAt(pos.line).text.length) return false;
      }
      const { text } = plan(cell.notebook);
      const rangeOffset = cell.document.offsetAt(range.start);
      if (!text.has(cell)) text.set(cell, []);
      text.get(cell).push({ range, text: newText, rangeOffset, rangeLength: cell.document.offsetAt(range.end) - rangeOffset });
    }
    if (!plans.size) return applyTextEdit(edit, options);
    for (const batch of plans.values()) if (!validate(batch)) return false;
    for (const batch of plans.values()) applyBatch(batch);
    return ordinary.length ? applyTextEdit({ _edits: ordinary }, options) : true;
  };

  function setActive(editor) {
    if (active !== editor) {
      active = editor;
      activeChanged(active);
    }
  }

  window.showNotebookDocument = async (notebook, options = {}) => {
    const { notebookHtml } = require('./notebookEditor.cjs');
    if (documents.get(notebook.uri.toString()) !== notebook) throw new Error('Notebook is closed');
    if (editors.has(notebook)) {
      const { editor, panel } = editors.get(notebook);
      panel.reveal(options.viewColumn, options.preserveFocus);
      if (options.selections) editor.selections = options.selections;
      if (!options.preserveFocus) setActive(editor);
      return editor;
    }
    const panel = window.createWebviewPanel('sidex.notebook', path.basename(notebook.uri.path), options, {
      enableScripts: true, enableForms: false, enableCommandUris: false,
      localResourceRoots: [], retainContextWhenHidden: true,
    });
    let nonce;
    let typing = false;
    let saving = false;
    let selections = options.selections?.length ? options.selections : [new NotebookRange(0, Math.min(1, notebook.cellCount))];
    let visibleRanges = [new NotebookRange(0, notebook.cellCount)];
    function post(type, data) {
      panel.webview.postMessage({ type, nonce, ...data });
    }
    function updateStatus() {
      const title = path.basename(notebook.uri.path);
      if (panel.title !== title) panel.title = title;
      post('status', { message: notebook.isDirty ? 'Unsaved changes' : 'Saved' });
    }
    const editor = {
      notebook, viewColumn: panel.viewColumn,
      get selection() { return selections[0]; },
      set selection(range) { editor.selections = [range]; },
      get selections() { return selections; },
      set selections(ranges) {
        selections = ranges.length ? ranges.slice() : [new NotebookRange(0, 0)];
        selectionChanged({ notebookEditor: editor, selections });
        const indices = notebook.getCells().filter(cell =>
          selections.some(range => range.start <= cell.index && cell.index < range.end)).map(cell => cell.index);
        post('select', { indices });
      },
      get visibleRanges() { return visibleRanges; },
      revealRange(range) {
        visibleRanges = [range];
        rangesChanged({ notebookEditor: editor, visibleRanges });
        post('reveal', { index: range.start });
      },
    };
    function render() {
      if (typing) return; // Do not reset the caret on every keystroke.
      const next = notebookHtml(notebook, selections);
      nonce = next.nonce;
      panel.webview.html = next.html;
    }
    async function handleMessage(message) {
      // Reject events from an earlier rendering: indices can now mean other cells.
      if (!nonce || message?.nonce !== nonce || notebook.isClosed) return;
      const { type, index, value } = message;
      if (type === 'save') {
        if (saving || (!notebook.isDirty && !notebook.isUntitled)) return;
        saving = true;
        try {
          if (!await save(notebook, false)) post('status', { message: 'Save cancelled' });
        } finally {
          saving = false;
        }
        return;
      }
      const edit = new api.WorkspaceEdit();
      let next;
      if (type === 'code' || type === 'markup') {
        const code = type === 'code';
        const language = code ? notebook.getCells().find(cell => cell.kind === api.NotebookCellKind.Code)?.document.languageId ?? 'plaintext' : 'markdown';
        const kind = code ? api.NotebookCellKind.Code : api.NotebookCellKind.Markup;
        next = Math.min(notebook.cellCount, Math.max(0, editor.selection.end));
        edit.set(notebook.uri, [NotebookEdit.insertCells(next, [new api.NotebookCellData(kind, '', language)])]);
      } else {
        if (!Number.isInteger(index) || index < 0 || index >= notebook.cellCount) return;
        if (type === 'select') {
          setActive(editor);
          editor.selection = new NotebookRange(index, index + 1);
          return;
        }
        if (type === 'edit' && typeof value === 'string') {
          typing = true;
          try { updateText(notebook.cellAt(index), value); } finally { typing = false; }
          return;
        }
        if (type !== 'delete') return;
        next = Math.max(0, Math.min(index, notebook.cellCount - 2));
        edit.set(notebook.uri, [NotebookEdit.deleteCells(new NotebookRange(index, index + 1))]);
      }
      if (await workspace.applyEdit(edit)) {
        editor.selection = new NotebookRange(next, Math.min(next + 1, notebook.cellCount));
        editor.revealRange(editor.selection);
      }
    }
    panel.webview.onDidReceiveMessage(message => {
      handleMessage(message).catch(error => window.showErrorMessage('Notebook edit failed: ' + error.message));
    });
    editors.set(notebook, { panel, editor, render, updateStatus });
    panel.onDidDispose(async () => {
      nonce = undefined;
      editors.delete(notebook);
      if (active === editor) setActive(undefined);
      visibleChanged(window.visibleNotebookEditors);
      if (notebook.isDirty) {
        const action = await window.showWarningMessage('Save changes to ' + panel.title + '?', 'Save', 'Discard', 'Reopen');
        if (editors.has(notebook)) return;
        if (action === 'Save' && !await notebook.save()) window.showErrorMessage('Could not save notebook');
        if (action !== 'Discard' && notebook.isDirty) {
          await window.showNotebookDocument(notebook);
          return;
        }
      }
      notebook.isClosed = true;
      documents.delete(notebook.uri.toString());
      notebook.getCells().forEach(removeCell);
      closed(notebook);
    });
    render();
    visibleChanged(window.visibleNotebookEditors);
    if (!options.preserveFocus) setActive(editor);
    return editor;
  };
}

module.exports = { installNotebookApi };
