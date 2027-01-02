'use strict';

// VS Code providers may return subclasses with private data or cyclic references.
// Keep the original items in the worker and send only the workbench DTOs.
function createLanguageProviders(api, host) {
  const sessions = new Map();
  const pending = new Map();
  // Keep original extension objects (including private/cyclic fields) in the
  // worker. A result list owns its handles until Monaco disposes the list.
  const lazyLists = new Map();
  function releaseList(id) {
    if (!lazyLists.delete(id)) return;
    for (const task of pending.values()) if (task.sessionId === id) task.source.cancel();
  }
  let nextId = 0;
  const kinds = new Set(['inlineCompletion', 'callHierarchy', 'typeHierarchy',
    'linkedEditing', 'multiDocumentHighlight', 'semanticTokensRange', 'evaluatableExpression', 'inlineValues', 'documentDrop', 'documentPaste',
    'onTypeFormatting', 'workspaceSymbol', 'semanticTokens', 'signatureHelp', 'color']);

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

  function toRange({ start, end }) {
    return new api.Range(start.line, start.character, end.line, end.character);
  }

  // Workspace symbols can carry private state which must survive resolution.
  // Bound retained queries just like hierarchy sessions.
  async function workspaceSymbols(entry, params, token) {
    const { provider } = entry;
    function serialize(item, sessionId, index) {
      return {
        name: item.name, kind: item.kind, tags: item.tags, containerName: item.containerName,
        location: { uri: item.location.uri.toString(), range: item.location.range }, sessionId, index,
      };
    }
    if (params.action === 'resolve') {
      const session = sessions.get(params.sessionId);
      if (session?.entry !== entry) return;
      const item = session.items[params.index];
      const resolved = item && await provider.resolveWorkspaceSymbol(item, token);
      return resolved && !token.isCancellationRequested ? serialize(resolved) : undefined;
    }
    const result = await provider.provideWorkspaceSymbols(params.query, token);
    if (!result?.length || token.isCancellationRequested) return [];
    if (provider.resolveWorkspaceSymbol) {
      if (sessions.size >= 64) sessions.delete(sessions.keys().next().value);
      sessions.set(params.requestId, { entry, items: result });
    }
    return result.map((item, index) => serialize(item, provider.resolveWorkspaceSymbol ? params.requestId : undefined, index));
  }

  async function extraProvider(entry, doc, params, pos, token) {
    const { provider } = entry;
    switch (params.kind) {
      case 'color': {
        if (params.action === 'present') {
          const { red, green, blue, alpha } = params.color;
          const result = await provider.provideColorPresentations(new api.Color(red, green, blue, alpha), {
            document: doc, range: toRange(params.range)
          }, token);
          const edit = ({ range, newText }) => ({ range, newText });
          return result?.map(({ label, textEdit, additionalTextEdits }) => ({
            label, textEdit: textEdit && edit(textEdit), additionalTextEdits: additionalTextEdits?.map(edit)
          }));
        }
        const values = await provider.provideDocumentColors(doc, token);
        return values?.map(({ range, color }) => ({ range, color: {
          red: color.red, green: color.green, blue: color.blue, alpha: color.alpha,
        } }));
      }
      case 'signatureHelp': {
        const context = params.context;
        if (context.activeSignatureHelp) {
          context.activeSignatureHelp = Object.assign(new api.SignatureHelp(), context.activeSignatureHelp);
        }
        const result = await provider.provideSignatureHelp(doc, pos, token, context);
        return result && {
          activeParameter: result.activeParameter ?? 0, activeSignature: result.activeSignature ?? 0,
          signatures: result.signatures.map(({ label, documentation, parameters, activeParameter }) => ({
            label, documentation, activeParameter,
            parameters: (parameters ?? []).map(p => ({ label: p.label, documentation: p.documentation })),
          })),
        };
      }
      case 'onTypeFormatting': {
        const edits = await provider.provideOnTypeFormattingEdits(doc, pos, params.ch, params.options, token);
        return edits?.map(({ range, newText }) => ({ range, newText }));
      }
      case 'semanticTokens':
      case 'semanticTokensRange': {
        const result = params.kind === 'semanticTokensRange'
          ? await provider.provideDocumentRangeSemanticTokens(doc, toRange(params.range), token)
          : typeof params.lastResultId === 'string' && provider.provideDocumentSemanticTokensEdits
            ? await provider.provideDocumentSemanticTokensEdits(doc, params.lastResultId, token)
            : await provider.provideDocumentSemanticTokens(doc, token);
        if (!result) return;
        if (result.edits) return {
          resultId: result.resultId,
          edits: result.edits.map(({ start, deleteCount, data }) => ({ start, deleteCount, data: data && Array.from(data) })),
        };
        return { data: Array.from(result.data), resultId: result.resultId };
      }
      case 'linkedEditing': {
        const result = await provider.provideLinkedEditingRanges(doc, pos, token);
        const pattern = result?.wordPattern;
        return result && { ranges: result.ranges, pattern: pattern && { source: pattern.source, flags: pattern.flags } };
      }
      case 'evaluatableExpression': {
        const result = await provider.provideEvaluatableExpression(doc, pos, token);
        return result && { range: result.range, expression: result.expression };
      }
      case 'inlineValues': {
        const context = { frameId: params.frameId, stoppedLocation: toRange(params.stoppedLocation) };
        const values = await provider.provideInlineValues(doc, toRange(params.range), context, token);
        return values?.map(item => {
          const { range, text, variableName, caseSensitiveLookup, expression } = item;
          if (typeof text === 'string') return { type: 'text', range, text };
          if (typeof caseSensitiveLookup === 'boolean') return { type: 'variable', range, variableName, caseSensitiveLookup };
          return { type: 'expression', range, expression };
        });
      }
      case 'multiDocumentHighlight': {
        const others = params.others.filter(item => host._textDocuments.get(item.uri)?.version === item.version)
          .map(item => host._makeDocumentProxy(item.uri));
        const results = await provider.provideMultiDocumentHighlights(doc, pos, others, token);
        return results?.map(item => ({ uri: item.uri.toString(),
          highlights: item.highlights.map(({ kind, range }) => ({ kind, range })) }));
      }
      case 'documentDrop':
      case 'documentPaste':
        return require('./transfer-providers.cjs').provideTransferEdit(api, host, entry, doc, params, token);
    }
  }

  async function provide(entry, params, token) {
    const { uri, position, version, kind } = params;
    if (kind === 'workspaceSymbol') return workspaceSymbols(entry, params, token);
    if (params.action === 'disposeTransfer' && (kind === 'documentDrop' || kind === 'documentPaste')) {
      return extraProvider(entry, undefined, params, undefined, token);
    }
    const doc = host._makeDocumentProxy(uri);
    if (!host._textDocuments.has(uri) || doc.version !== version || !host._matchSelector(entry.selector, doc)) return;
    const pos = position && new api.Position(position.line, position.character);
    if (kind !== 'inlineCompletion' && kind !== 'callHierarchy' && kind !== 'typeHierarchy') {
      const result = await extraProvider(entry, doc, params, pos, token);
      if (!token.isCancellationRequested && host._textDocuments.get(uri)?.version === version) return result;
      return;
    }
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
    serializeList(entry, items, method, serialize) {
      if (!items.length || typeof entry.provider[method] !== 'function') return items.map(serialize);
      // Bound abandoned lists as well (window reload, timed-out requests).
      if (lazyLists.size >= 128) releaseList(lazyLists.keys().next().value);
      const sessionId = ++nextId;
      const results = items.map((item, index) => ({ ...serialize(item), resolveHandle: { sessionId, index } }));
      lazyLists.set(sessionId, { entry, items, method, serialize, windowId: host._contextStorage.windowId });
      return results;
    },
    disposeProvider(entry) {
      for (const [id, list] of lazyLists) if (list.entry === entry) releaseList(id);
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
        if (lazyLists.get(params.sessionId)?.windowId === host._contextStorage.windowId) releaseList(params.sessionId);
        return;
      }
      const list = action === 'resolveItem' ? lazyLists.get(params.sessionId) : undefined;
      if (list ? list.windowId !== host._contextStorage.windowId : !kinds.has(kind)) return;
      const entry = list?.entry ?? host._providers[kind].find(p => p.providerId === providerId);
      if (!entry) return;
      const source = new api.CancellationTokenSource();
      pending.set(requestId, { entry, source, sessionId: list && params.sessionId });
      try {
        if (list) {
          const item = Number.isSafeInteger(params.index) && list.items[params.index];
          if (!item) return;
          const result = await entry.provider[list.method](item, source.token);
          if (source.token.isCancellationRequested || !lazyLists.has(params.sessionId)) return;
          return list.serialize(result ?? item);
        }
        if ((kind === 'callHierarchy' || kind === 'typeHierarchy') && action !== 'provide') {
          return await expand(entry, params, source.token);
        }
        return await provide(entry, params, source.token);
      } finally {
        pending.delete(requestId);
        source.dispose();
      }
    },
  };
}

module.exports = { createLanguageProviders };
