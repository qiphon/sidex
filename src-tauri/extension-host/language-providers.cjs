'use strict';

// VS Code providers may return subclasses with private data or cyclic references.
// Keep the original items in the worker and send only the workbench DTOs.
function createLanguageProviders(api, host) {
  const sessions = new Map();
  const pending = new Map();
  let nextId = 0;
  const kinds = new Set(['inlineCompletion', 'callHierarchy', 'typeHierarchy']);

  function itemDto(session, item) {
    let id = session.ids.get(item);
    if (!id) {
      id = String(session.items.size + 1);
      session.ids.set(item, id);
      session.items.set(id, item);
    }
    return {
      _sessionId: session.id, _itemId: id, name: item.name, kind: item.kind,
      detail: item.detail, tags: item.tags, uri: item.uri.toString(),
      range: item.range, selectionRange: item.selectionRange,
    };
  }

  async function expand(entry, params, token) {
    const session = sessions.get(params.sessionId);
    const item = session?.items.get(params.itemId);
    if (!item || session.entry !== entry) return [];
    const provider = entry.provider;
    let result;
    if (params.kind === 'callHierarchy') {
      const incoming = params.action === 'incoming';
      result = incoming ? await provider.provideCallHierarchyIncomingCalls(item, token)
        : await provider.provideCallHierarchyOutgoingCalls(item, token);
      if (token.isCancellationRequested || !sessions.has(session.id)) return [];
      return (result ?? []).map(call => incoming
        ? { from: itemDto(session, call.from), fromRanges: call.fromRanges }
        : { to: itemDto(session, call.to), fromRanges: call.fromRanges });
    }
    result = params.action === 'supertypes' ? await provider.provideTypeHierarchySupertypes(item, token)
      : await provider.provideTypeHierarchySubtypes(item, token);
    if (token.isCancellationRequested || !sessions.has(session.id)) return [];
    return (result ?? []).map(type => itemDto(session, type));
  }

  async function provide(entry, params, token) {
    const { uri, position, version, kind } = params;
    const doc = host._makeDocumentProxy(uri);
    if (!host._textDocuments.has(uri) || doc.version !== version || !host._matchSelector(entry.selector, doc)) return;
    const pos = new api.Position(position.line, position.character);
    const { provider } = entry;
    if (kind === 'inlineCompletion') {
      const selected = params.selected;
      const context = {
        triggerKind: params.automatic ? api.InlineCompletionTriggerKind.Automatic : api.InlineCompletionTriggerKind.Invoke,
        selectedCompletionInfo: selected && { text: selected.text, range: new api.Range(selected.start, selected.end) },
      };
      const result = await provider.provideInlineCompletionItems(doc, pos, context, token);
      if (!result || token.isCancellationRequested || doc.version !== version) return;
      return (Array.isArray(result) ? result : result.items).map(({ insertText, filterText, range, command }) => ({
        insertText: insertText instanceof api.SnippetString ? { snippet: insertText.value } : insertText,
        filterText, range,
        command: command && { id: command.command, title: command.title, arguments: command.arguments },
      }));
    }
    const result = kind === 'callHierarchy' ? await provider.prepareCallHierarchy(doc, pos, token)
      : await provider.prepareTypeHierarchy(doc, pos, token);
    if (!result || token.isCancellationRequested || doc.version !== version) return;
    const roots = Array.isArray(result) ? result : [result];
    if (!roots.length) return;
    const session = { id: params.requestId, entry, items: new Map(), ids: new WeakMap() };
    const dtos = roots.map(item => itemDto(session, item));
    // Also bound abandoned sessions if the window disconnects without disposing.
    if (sessions.size >= 64) sessions.delete(sessions.keys().next().value);
    sessions.set(session.id, session);
    return dtos;
  }

  return {
    allocate(kind) { return kinds.has(kind) ? ++nextId : undefined; },
    disposeProvider(entry) {
      for (const [id, session] of sessions) if (session.entry === entry) sessions.delete(id);
      for (const task of pending.values()) if (task.entry === entry) task.source.cancel();
    },
    async request(params) {
      const { action, kind, requestId, providerId } = params;
      if (action === 'cancel') {
        pending.get(requestId)?.source.cancel();
        sessions.delete(requestId);
        return;
      }
      if (action === 'release') {
        sessions.delete(params.sessionId);
        return;
      }
      if (!kinds.has(kind)) return;
      const entry = host._providers[kind].find(p => p.providerId === providerId);
      if (!entry) return;
      const source = new api.CancellationTokenSource();
      pending.set(requestId, { entry, source });
      try {
        return action === 'provide' ? await provide(entry, params, source.token) : await expand(entry, params, source.token);
      } finally {
        pending.delete(requestId);
        source.dispose();
      }
    },
  };
}

module.exports = { createLanguageProviders };
