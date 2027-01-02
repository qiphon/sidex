'use strict';

const { randomUUID } = require('node:crypto');

// Keep original provider objects (including non-serializable state) in this host.
// Unregistering a provider also releases any abandoned clipboard and edit data.
const caches = new WeakMap();
const fileIds = new WeakMap();

function transferItem(api, host, item, prepared) {
  const cached = prepared.get(item.id);
  if (cached) return cached;
  const value = new api.DataTransferItem(item.text ?? '');
  if (item.file) {
    const { id, name, uri } = item.file;
    const windowId = host._contextStorage.windowId;
    let bytes;
    const file = {
      name, uri: uri ? api.Uri.parse(uri) : undefined,
      data() {
        return bytes ??= host._requestWorkbench('resolveTransferFile', { id, windowId }).then(encoded => {
          if (typeof encoded !== 'string') throw Error('Transfer file no longer available');
          return new Uint8Array(Buffer.from(encoded, 'base64'));
        });
      },
    };
    fileIds.set(file, id);
    value.asFile = () => file;
  }
  return value;
}

function serializeEdit(host, edit) {
  let additionalEdit;
  if (edit.additionalEdit) {
    // A createFile with DataTransferFile contents can reference the original
    // workbench file directly. Never copy its bytes through both IPC hops.
    additionalEdit = edit.additionalEdit._edits.map(change => {
      const dataId = fileIds.get(change.options?.contents);
      const value = dataId ? { ...change, options: { ...change.options, contents: undefined } } : change;
      const [wire] = host._serializeWorkspaceEdit({ _edits: [value] });
      return { ...wire, dataId };
    });
  }
  return {
    title: edit.title, kind: edit.kind?.value, yieldTo: edit.yieldTo?.map(kind => kind.value),
    insertText: typeof edit.insertText === 'string' ? edit.insertText : { snippet: edit.insertText.value },
    additionalEdit,
  };
}

async function provideTransferEdit(api, host, entry, doc, params, token) {
  const { action, sessionId, version, uri } = params;
  const paste = params.kind === 'documentPaste';
  const { provider } = entry;
  if (!caches.has(entry)) caches.set(entry, { prepared: new Map(), sessions: new Map() });
  const cache = caches.get(entry);
  if (action === 'disposeTransfer') {
    cache.sessions.delete(sessionId);
    return;
  }
  const stale = () => token.isCancellationRequested || !doc || doc.version !== version;
  if (stale()) return;

  if (action === 'resolveTransfer') {
    const session = cache.sessions.get(sessionId);
    if (!session || session.uri !== uri || session.version !== version) return;
    const edit = session.edits[params.editId];
    if (!edit) return;
    const resolve = paste ? provider.resolveDocumentPasteEdit : provider.resolveDocumentDropEdit;
    const resolved = await resolve?.call(provider, edit, token) ?? edit;
    if (!stale() && cache.sessions.has(sessionId)) return serializeEdit(host, resolved);
    return;
  }

  const data = new api.DataTransfer(params.items.map(item => [item.mime, transferItem(api, host, item, cache.prepared)]));
  const ranges = params.ranges?.map(range => new api.Range(range.start, range.end));
  if (action === 'prepareTransfer') {
    if (!paste || !provider.prepareDocumentPaste) return;
    const existing = new Set(Array.from(data, ([, item]) => item));
    const prepared = new Map();
    cache.prepared = prepared;
    await provider.prepareDocumentPaste(doc, ranges, data, token);
    if (stale()) return;
    const added = [];
    for (const [mime, item] of data) {
      if (existing.has(item)) continue;
      const id = randomUUID();
      prepared.set(id, item);
      added.push({ mime, text: await item.asString(), id });
    }
    return added;
  }

  const result = paste
    ? await provider.provideDocumentPasteEdits?.(doc, ranges, data, {
      only: params.only === undefined ? undefined : new api.DocumentDropOrPasteEditKind(params.only),
      triggerKind: params.triggerKind,
    }, token)
    : await provider.provideDocumentDropEdits(doc, new api.Position(params.position.line, params.position.character), data, token);
  if (!result || stale()) return;
  const edits = Array.isArray(result) ? result : [result];
  const wire = edits.map(edit => serializeEdit(host, edit));
  if (edits.length && (paste ? provider.resolveDocumentPasteEdit : provider.resolveDocumentDropEdit)) {
    if (cache.sessions.size >= 64) cache.sessions.delete(cache.sessions.keys().next().value);
    cache.sessions.set(sessionId, { uri, version, edits });
  }
  return wire;
}

module.exports = { provideTransferEdit, transferItem };
