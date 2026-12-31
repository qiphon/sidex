'use strict';

if (!process.versions.bun) throw new Error('SideX extension host requires Bun');

const fs = require('fs');
const { resolveExtensionEntry } = require('./extension-entry.cjs');
const path = require('path');
const { pathToFileURL } = require('url');
const { EventEmitter } = require('events');
const { AsyncLocalStorage } = require('node:async_hooks');
const { isDeepStrictEqual } = require('node:util');
const crypto = require('crypto');
const typescriptPackage = require('./bun-vscode-shim.cjs').findTypeScriptPackage();
const bundledTsdk = typescriptPackage && path.join(typescriptPackage, 'lib');

process.on('uncaughtException', (err) => {
  try {
    process.stderr.write(`[ext-host] uncaught exception: ${err?.stack || err?.message || String(err)}\n`);
  } catch {}
});

// Older extensions consult configuration directly, sometimes reading the whole section.
const disabledTelemetry = Object.freeze({ telemetryLevel: 'off', enableTelemetry: false, enableCrashReporter: false });
const isTelemetrySetting = key => key === 'telemetry' || key.startsWith('telemetry.');

const _isWin = process.platform === 'win32';

function uriPathToFsPath(uriPath) {
  if (!uriPath) return uriPath;
  if (_isWin && /^\/[A-Za-z]:/.test(uriPath)) {
    return uriPath.slice(1).replace(/\//g, '\\');
  }
  return uriPath;
}

// A directory used as <base> must keep relative module imports and CSS URLs
// working even on Tauri origins where the webview service worker is disabled.
function webviewDirectoryUri(nativePath, roots) {
  if (!roots?.length || !path.isAbsolute(nativePath)) return;
  try {
    if (!fs.statSync(nativePath).isDirectory()) return;
    const directory = fs.realpathSync(nativePath);
    const allowed = roots.some(root => {
      if (root?.scheme !== 'file' || !root.fsPath) return false;
      try {
        const relative = path.relative(fs.realpathSync(root.fsPath), directory);
        return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
      } catch { return false; }
    });
    if (!allowed) return;
    // sidex-asset strips a leading slash and decodes the remaining path.
    // VscUri.toString performs that encoding once, including literal '%'.
    const resourcePath = '/' + directory.split(path.sep).join('/');
    return _isWin
      ? new VscUri('https', 'sidex-asset.localhost', resourcePath)
      : new VscUri('sidex-asset', 'localhost', resourcePath);
  } catch { return undefined; }
}

const VSCODE_RESOURCE_RE = /https:\/\/file\+[^.]*\.vscode-resource\.vscode-cdn\.net(\/[^"')\s]*)/g;

function extractResourcePath(url) {
  const m = /https:\/\/file\+[^.]*\.vscode-resource\.vscode-cdn\.net(\/[^"')\s]*)/.exec(url);
  return m ? uriPathToFsPath(decodeURIComponent(m[1])) : null;
}

function inlineWebviewResources(html) {
  if (!html || typeof html !== 'string') return html;
  let result = html;

  result = result.replace(
    /<link[^>]+href=["'](https:\/\/file\+[^.]*\.vscode-resource\.vscode-cdn\.net\/[^"']+\.css)["'][^>]*\/?>/gi,
    (_match, url) => {
      const p = extractResourcePath(url);
      if (!p) return _match;
      try {
        let css = fs.readFileSync(p, 'utf8');
        css = inlineCssUrls(css);
        return `<style>${css}</style>`;
      } catch { return _match; }
    }
  );

  result = result.replace(
    /<script[^>]+src=["'](https:\/\/file\+[^.]*\.vscode-resource\.vscode-cdn\.net\/[^"']+\.js)["'][^>]*><\/script>/gi,
    (_match, url) => {
      const p = extractResourcePath(url);
      if (!p) return _match;
      try {
        const content = fs.readFileSync(p, 'utf8').replace(/<\/script/gi, '<\\/script');
        return `<script>${content}<\/script>`;
      } catch { return _match; }
    }
  );

  const binaryMimes = {
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
    '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
  };
  result = result.replace(VSCODE_RESOURCE_RE, (_match, rawPath) => {
    const p = decodeURIComponent(rawPath);
    const ext = path.extname(p).toLowerCase();
    const mime = binaryMimes[ext];
    if (mime) {
      try { return `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`; } catch { return _match; }
    }
    try {
      const content = fs.readFileSync(p, 'utf8');
      const guessedMime = ext === '.css' ? 'text/css' : ext === '.js' ? 'text/javascript' : 'text/plain';
      return `data:${guessedMime};base64,${Buffer.from(content).toString('base64')}`;
    } catch { return _match; }
  });

  result = result.replace(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '');

  return result;
}

function inlineCssUrls(css) {
  const binaryMimes = {
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
    '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
  };
  return css.replace(/url\(["']?(https:\/\/file\+[^.]*\.vscode-resource\.vscode-cdn\.net\/[^"')\s]+)["']?\)/gi, (_match, url) => {
    const p = extractResourcePath(url);
    if (!p) return _match;
    const mime = binaryMimes[path.extname(p).toLowerCase()];
    if (!mime) return _match;
    try { return `url(data:${mime};base64,${fs.readFileSync(p).toString('base64')})`; } catch { return _match; }
  });
}

process.on('unhandledRejection', (reason) => {
  try {
    process.stderr.write(`[ext-host] unhandled rejection: ${reason?.stack || reason?.message || String(reason)}\n`);
  } catch {}
});

process.env.VSCODE_NLS_CONFIG = JSON.stringify({
  userLocale: 'en',
  osLocale: 'en',
  resolvedLanguage: 'en',
  locale: 'en',
  availableLanguages: {},
});

class ExtensionHost extends EventEmitter {
  constructor() {
    super();
    this._extensions = new Map();
    this._extensionIds = new Map();
    this._diagnostics = new Map();
    this._commands = new Map();
    this._providers = {
      completion: [],
      hover: [],
      definition: [],
      references: [],
      documentSymbol: [],
      codeAction: [],
      codeLens: [],
      formatting: [],
      rangeFormatting: [],
      signatureHelp: [],
      documentHighlight: [],
      rename: [],
      documentLink: [],
      foldingRange: [],
      selectionRange: [],
      inlayHint: [],
      typeDefinition: [],
      implementation: [],
      declaration: [],
      color: [],
      onTypeFormatting: [],
      semanticTokens: [],
      workspaceSymbol: [],
    };
    this._reqId = 0;
    this._nextFormatterId = 0;
    this._pendingRequests = new Map();
    this._quickInputs = new Map();
    this._disposables = [];
    this._extensionPaths = [];
    this._outputChannels = new Map();
    this._textDocuments = new Map();
    this._editors = new Map();
    this._activeEditorId = null;
    this._editorValues = new Map();
    this._nextDecorationTypeId = 0;
    this._decorationTypes = new Map();
    this._workspaceFolders = [];
    this._workspaceChecks = new Map();
    this._activeWorkspaceScans = 0;
    this._workspaceScanQueue = [];
    this._treeProviders = new Map();
    this._textContentProviders = new Map();
    this._activationContext = new AsyncLocalStorage();
    this._configuration = new Map([['telemetry', disabledTelemetry]]);
    for (const [key, value] of Object.entries(disabledTelemetry)) {
      this._configuration.set('telemetry.' + key, value);
    }
    this._configurationScopes = new Map();
    this._languageConfigurations = new Map();
    this._visibleStatusBarItems = new Map();
    this._fileWatchers = new Map();
    this._nextWatcherId = 1;
    this._activationPromises = new Map();
    this._startupQueue = new Map();
    this._failedExtensions = new Map();
  }

  initialize() {
    this._registerBuiltinCommands();
    log('host initialized');
  }

  async shutdown() {
    this._shuttingDown = true;
    this._workspaceChecks.clear();
    for (const id of this._startupQueue.keys()) this._cancelStartup(id);
    const pending = Array.from(this._extensions, ([id, ext]) => this._deactivateExtension(id, ext));
    // A misbehaving extension must not keep the editor or orphan host alive.
    let timer;
    try {
      await Promise.race([Promise.allSettled(pending), new Promise(resolve => { timer = setTimeout(resolve, 2500); })]);
    } finally { clearTimeout(timer); }
    this._extensions.clear();
    this._extensionIds.clear();
    this._activationIndex = undefined;
    log('host shut down');
  }


  handleMessage(msg) {
    const { id, type, method, params } = msg;

    switch (type || method) {
      case 'ping':
        return { id, type: 'pong' };
      case 'initialize':
        return this._handleInitialize(id, params);
      case 'discoverExtensions':
        return this._handleDiscoverExtensions(id, params);
      case 'loadExtension':
        return this._handleLoadExtension(id, params);
      case 'activateExtension':
        return this._handleActivateExtension(id, params);
      case 'deactivateExtension':
        return this._handleDeactivateExtension(id, params);
      case 'executeCommand':
        return this._handleExecuteCommand(id, params);
      case 'documentOpened':
        return this._handleDocumentOpened(id, params);
      case 'documentChanged':
        return this._handleDocumentChanged(id, params);
      case 'documentClosed':
        return this._handleDocumentClosed(id, params);
      case 'provideCompletionItems':
        return this._handleProvideCompletionItems(id, params);
      case 'resolveModuleSource':
        return { id, result: require('./module-source.cjs').resolveModuleSource(require('./typescript/lib/typescript.js'), params.file, params.specifier) };
      case 'resolveVirtualDocument': {
        const uri = VscUri.parse(params.uri);
        const provider = this._textContentProviders.get(uri.scheme)?.at(-1)?.provider;
        if (!provider) return { id, result: null };
        const cached = this._textDocuments.get(uri.toString());
        if (params.initial && cached) return { id, result: { text: cached.text, languageId: cached.languageId } };
        return Promise.resolve(provider.provideTextDocumentContent(uri, { isCancellationRequested: false, onCancellationRequested: noopEvent }))
          .then(text => ({ id, result: typeof text === 'string' ? { text, languageId: cached?.languageId || 'plaintext' } : null }));
      }
      case 'getTreeChildren':
        return this._getTreeChildren(id, params);
      case 'executeTreeItem':
        return this._executeTreeItem(id, params);
      case 'provideHover':
        return this._handleProvideHover(id, params);
      case 'provideDefinition':
        return this._handleProvideDefinition(id, params);
      case 'provideReferences':
        return this._handleProvideReferences(id, params);
      case 'provideDocumentSymbols':
        return this._handleProvideDocumentSymbols(id, params);
      case 'provideCodeActions':
        return this._invokeProviders('codeAction', id, params);
      case 'provideCodeLenses':
        return this._invokeProviders('codeLens', id, params);
      case 'provideFormatting':
        return this._invokeProviders('formatting', id, params);
      case 'provideRangeFormatting':
        return this._invokeProviders('rangeFormatting', id, params);
      case 'provideSignatureHelp':
        return this._invokeProviders('signatureHelp', id, params);
      case 'provideDocumentHighlight':
        return this._invokeProviders('documentHighlight', id, params);
      case 'provideRename':
        return this._handleProvideRename(id, params);
      case 'prepareRename':
        return this._handlePrepareRename(id, params);
      case 'provideDocumentLinks':
        return this._invokeProviders('documentLink', id, params);
      case 'provideFoldingRanges':
        return this._invokeProviders('foldingRange', id, params);
      case 'provideSelectionRanges':
        return this._invokeProviders('selectionRange', id, params);
      case 'provideInlayHints':
        return this._invokeProviders('inlayHint', id, params);
      case 'provideTypeDefinition':
        return this._invokeProviders('typeDefinition', id, params);
      case 'provideImplementation':
        return this._invokeProviders('implementation', id, params);
      case 'provideDeclaration':
        return this._invokeProviders('declaration', id, params);
      case 'provideDocumentColors':
        return this._invokeProviders('color', id, params);
      case 'provideSemanticTokens':
        return this._invokeProviders('semanticTokens', id, params);
      case 'provideWorkspaceSymbols':
        return this._invokeProviders('workspaceSymbol', id, params);
      case 'documentWillSave':
        return this._participateInSave(params).then(() => ({ id, result: true }));
      case 'fileOperationWillRun':
        return this._fileOperation(params, true).then(result => ({ id, result }));
      case 'cancelFileOperation':
        this._fileParticipants.get(params.operationId)?.cancel();
        return { id, result: true };
      case 'fileOperationDidRun':
        return this._fileOperation(params, false).then(() => ({ id, result: true }));
      case 'documentSaved':
        return this._handleDocumentSaved(id, params);
      case 'activeEditorChanged':
        return this._handleActiveEditorChanged(id, params);
      case 'editorsDelta':
        return this._handleEditorsDelta(id, params);
      case 'tabGroupsChanged':
        this._acceptTabGroups(params);
        return { id, result: true };
      case 'editorPropertiesChanged':
        return this._handleEditorPropertiesChanged(id, params);
      case 'messageResponse':
        return this._handleMessageResponse(id, params);
      case 'quickInputEvent':
        this._quickInputs.get(params.sessionId)?.(params);
        return;
      case 'setLanguageConfiguration':
        return this._handleSetLanguageConfiguration(id, params);
      case 'fileWatchEvent':
        return this._handleFileWatchEvent(id, params);
      case 'listExtensions':
        return this._handleListExtensions(id);
      case 'getDiagnostics':
        return this._handleGetDiagnostics(id, params);
      case 'setConfiguration':
        return this._handleSetConfiguration(id, params);
      case 'getProviderCapabilities':
        return this._handleGetProviderCapabilities(id);
      case 'getExtensionState':
        // A workbench may attach to a worker that already hosts extensions.
        if (params?.workbenchCommands === true) this._workbenchCommands = true;
        return this._handleGetExtensionState(id);
      case 'resetPanels':
        return this._handleResetPanels(id);
      case 'activateByEvent':
        this._checkActivationEvents(params?.event || '');
        return { id, result: true };
      case 'viewOpened':
        this._checkActivationEvents(`onView:${params?.viewId || ''}`);
        return { id, result: true };
      case 'handleUri':
        this._checkActivationEvents('onUri');
        if (this._uriHandler && typeof this._uriHandler.handleUri === 'function') {
          try { this._uriHandler.handleUri(params?.uri); } catch {}
        }
        return { id, result: true };
      case 'debugFocus':
        this.emit('debugFocus', params);
        return { id, result: true };
      case 'debugStarted':
        this._checkActivationEvents('onDebug');
        if (params?.type) this._checkActivationEvents(`onDebugResolve:${params.type}`);
        return { id, result: true };
      case 'resolveWebviewView':
        return this._handleResolveWebviewView(id, params);
      case 'webviewViewMessage':
        return this._handleWebviewViewMessage(id, params);
      case 'webviewViewVisible':
        return this._handleWebviewViewVisible(id, params);
      case 'webviewViewDispose':
        return this._handleWebviewViewDispose(id, params);
      case 'webviewMessage':
        return this._handleWebviewMessage(id, params);
      case 'webviewPanelClosed':
        return this._handleWebviewPanelClosed(id, params);
      case 'workbenchCommandResult':
        if (params?.editorState && this._activeEditorId) {
          const ed = this._editors.get(this._activeEditorId);
          if (ed && params.editorState.selections) {
            ed.selections = params.editorState.selections;
            ed._vscSelections = params.editorState.selections.map(
              s => new VscSelection(s.anchor?.line ?? 0, s.anchor?.character ?? 0, s.active?.line ?? 0, s.active?.character ?? 0)
            );
          }
        }
        this.emit('inbound', { type: 'workbenchCommandResult', reqId: params?.reqId, result: params?.result, error: params?.error });
        return { id, result: true };
      default:
        return { id, error: `unknown method: ${type || method}` };
    }
  }


  _handleInitialize(id, params) {
    if (params && params.extensionPaths) {
      this._extensionPaths = params.extensionPaths;
    }
    if (Array.isArray(params?.workspaceFolders)) {
      const previous = this._workspaceFolders;
      this._workspaceFolders = params.workspaceFolders;
      const describe = (folders, other) => folders.flatMap((folder, index) => other.includes(folder) ? [] : [{
        uri: VscUri.file(folder), name: path.basename(folder), index,
      }]);
      const added = describe(this._workspaceFolders, previous);
      const removed = describe(previous, this._workspaceFolders);
      for (const folder of removed) this._workspaceChecks.delete(previous[folder.index]);
      for (const folder of added) this._workspaceChecks.set(this._workspaceFolders[folder.index], new Map());
      if (added.length || removed.length) this._onWorkspaceFoldersChangeEvent.fire({ added, removed });
      if (added.length) {
        const roots = added.map(folder => this._workspaceFolders[folder.index]);
        for (const extId of this._activationOwners().workspace) {
          const ext = this._extensions.get(extId);
          if (ext.activated) continue;
          void this._activateForWorkspace(extId, ext, roots).catch(error => log('workspace activation failed: ' + error.message));
        }
      }
    }
    return {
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
      },
    };
  }

  _handleDiscoverExtensions(id, params) {
    if (this._catalogLocked) {
      return { id, result: Array.from(this._extensions.values(), ({ manifest, extensionPath }) => ({
        id: manifest.id, name: manifest.name, path: extensionPath, activationEvents: manifest.activationEvents,
      })) };
    }
    const searchPaths = (params && params.paths) || this._extensionPaths;
    const discovered = [];
    for (const searchPath of searchPaths) {
      try {
        if (!fs.existsSync(searchPath)) continue;
        const entries = fs.readdirSync(searchPath, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const extDir = path.join(searchPath, entry.name);
          const pkgPath = path.join(extDir, 'package.json');
          if (!fs.existsSync(pkgPath)) continue;
          try {
            const manifest = this._readManifest(extDir);
            discovered.push({
              id: manifest.id,
              name: manifest.name,
              path: extDir,
              activationEvents: manifest.activationEvents,
            });
          } catch (e) {
            log(`skip ${entry.name}: ${e.message}`);
          }
        }
      } catch (e) {
        log(`scan error ${searchPath}: ${e.message}`);
      }
    }
    return { id, result: discovered };
  }

  _registerExtension(manifest, extensionPath) {
    // Manifest casing is public. All lookup and activation paths must still
    // refer to a single owner when the gallery or another plugin folds it.
    const key = manifest.id.toLowerCase();
    const id = this._extensionIds.get(key) ?? manifest.id;
    const existing = this._extensions.get(id);
    // A running desktop worker cannot widen its catalog via loadExtension.
    // Installation and profile changes establish a fresh worker first.
    if (this._catalogLocked && (!existing || existing.extensionPath !== extensionPath ||
        existing.manifest.version !== manifest.version || existing.manifest.main !== manifest.main)) {
      throw new Error('Extension is not in the enabled profile catalog');
    }
    if (existing?.activated || this._activationPromises.has(id)) return existing;
    // A repeated load from the same profile must not discard pending startup.
    if (existing && existing.extensionPath === extensionPath && !this._failedExtensions.has(id) &&
        isDeepStrictEqual(existing.manifest.packageJSON, manifest.packageJSON)) return existing;
    if (existing) this._cancelStartup(id);
    this._activationIndex = undefined;
    this._registerConfigurationDefaults(manifest);
    this._extensionIds.set(key, id);
    if (this._failedExtensions.delete(id) && existing?.extensionPath === extensionPath) {
      // Bun shares the entry cache for require() and import(). A repaired
      // extension reloaded at the same path must not run the old activate().
      const entry = resolveExtensionEntry(extensionPath, manifest.main);
      if (entry) delete require.cache[entry];
    }
    const ext = existing ?? { catalogOrder: this._extensions.size, startupGeneration: 0 };
    Object.assign(ext, { manifest, extensionPath, module: null, context: null, exports: undefined, activated: false });
    this._extensions.set(id, ext);
    return ext;
  }

  _handleLoadExtension(id, params) {
    try {
      const { extensionPath } = params;
      const manifest = this._readManifest(extensionPath);
      const extensionId = this._extensionIds.get(manifest.id.toLowerCase()) ?? manifest.id;
      const previous = this._extensions.get(extensionId);
      const changed = previous?.extensionPath !== extensionPath || previous?.manifest.version !== manifest.version;
      const ext = this._registerExtension(manifest, extensionPath);
      const result = { extensionId, name: ext.manifest.name };
      if (ext.activated) result.alreadyActive = true;
      if (changed && ext.manifest === manifest) this._onExtensionsChangeEvent.fire();
      return { id, result };
    } catch (e) {
      return { id, error: e.message };
    }
  }

  async _handleActivateExtension(id, params) {
    try {
      const extensionId = this._extensionIds.get(params.extensionId.toLowerCase()) ?? params.extensionId;
      const ext = this._extensions.get(extensionId);
      if (params.startup && ext && !ext.activated) {
        const { activationEvents: events, commandIds } = ext.manifest;
        // Only defer events the desktop is guaranteed to dispatch. For
        // example, a view currently needs its provider before it can open.
        const commands = new Set(commandIds);
        const lazy = events.length && events.every(event => event === 'onStartupFinished'
          || event === 'onLanguage' || event.startsWith('onLanguage:') || event.startsWith('workspaceContains:')
          || (event.startsWith('onCommand:') && commands.has(event.slice('onCommand:'.length))));
        if (lazy && ![...this._textDocuments.values()].some(doc =>
          events.includes('onLanguage') || events.includes(`onLanguage:${doc.languageId}`))) {
          if (events.some(event => event.startsWith('workspaceContains:'))) {
            const generation = ext.startupGeneration;
            const active = await this._activateForWorkspace(extensionId, ext, this._workspaceFolders);
            // A stale miss must not fall through to onStartupFinished either.
            if (generation !== ext.startupGeneration || this._shuttingDown) {
              return { id, result: { activated: false } };
            }
            if (active) return { id, result: { activated: true } };
          }
          const startup = events.includes('onStartupFinished');
          if (startup && !this._initialEditorsReceived && !this._startupFinished) {
            (this._deferredStartupActivations ??= new Set()).add(extensionId);
          }
          if (!startup || this._deferredStartupActivations?.has(extensionId)) {
            return { id, result: { activated: false, deferred: true } };
          }
        }
      }
      if (params.startup && ext && !ext.activated) {
        await this._queueStartup(extensionId);
      } else {
        await this._activateExtension(extensionId);
      }
      return { id, result: { activated: true } };
    } catch (e) {
      log(`activation error (${params.extensionId}): ${e.message}`);
      return { id, error: e.message };
    }
  }

  async _handleDeactivateExtension(id, { extensionId }) {
    extensionId = this._extensionIds.get(extensionId.toLowerCase()) ?? extensionId;
    this._cancelStartup(extensionId);
    const ext = this._extensions.get(extensionId);
    if (!ext) return { id, error: `extension not found: ${extensionId}` };
    await this._deactivateExtension(extensionId, ext);
    return { id, result: { deactivated: true } };
  }

  _disposeExtensionRegistrations(id, context) {
    for (const subscription of context?.subscriptions ?? []) {
      try { subscription.dispose(); }
      catch (error) { log(`dispose error (${id}): ${error.message}`); }
    }
    // Some extensions keep their TreeView outside context.subscriptions.
    for (const tree of this._treeProviders.values()) {
      if (tree.owner === id) tree.dispose();
    }
  }

  _deactivateExtension(id, ext) {
    if (ext.deactivation) return ext.deactivation;
    const activation = this._activationPromises.get(id);
    ext.deactivation = Promise.resolve(activation).catch(() => {}).then(async () => {
      if (!ext.activated) return;
      try {
        const completion = ext.module?.deactivate?.();
        await completion;
      } catch (error) {
        log(`deactivate error (${id}): ${error.message}`);
      } finally {
        this._disposeExtensionRegistrations(id, ext.context);
        ext.activated = false;
        ext.context = null;
        ext.exports = undefined;
      }
    }).finally(() => { ext.deactivation = undefined; });
    return ext.deactivation;
  }

  async _handleExecuteCommand(id, params) {
    const { command, args } = params;
    try {
      const handler = await this._resolveCommand(command);
      if (!handler) return { id, error: `unknown command: ${command}` };
      const result = handler(...(args || []).map(reviveCommandArgument));
      if (result && typeof result.then === 'function') {
        result
          .then((r) => this.emit('event', { id, result: r ?? null }))
          .catch((e) => this.emit('event', { id, error: e.message }));
        return undefined;
      }
      return { id, result: result ?? null };
    } catch (e) {
      return { id, error: e.message };
    }
  }

  _handleDocumentOpened(id, params) {
    const { uri, languageId, version, text, isDirty } = params;
    this._storeDocument(uri, { languageId, version, text: text || '', isDirty: !!isDirty });
    this._onDocumentEvent.fire(this._makeDocumentProxy(uri));
    this._checkActivationEvents(`onLanguage:${languageId}`);
    return { id, result: true };
  }

  _handleDocumentChanged(id, params) {
    const { uri, previousVersion, version, text, changes, isDirty } = params;
    const doc = this._textDocuments.get(uri);
    const resync = () => {
      this.emit('event', { type: 'documentResyncRequired', uri });
      return { id, error: 'document version or change range mismatch' };
    };
    if (previousVersion !== undefined && text === undefined) {
      if (!doc || doc.version !== previousVersion || !Number.isSafeInteger(version) || version <= previousVersion || !Array.isArray(changes)) return resync();
      const edits = [...changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
      let boundary = doc.text.length;
      for (const edit of edits) {
        const { rangeOffset, rangeLength, text: replacement } = edit;
        if (!Number.isSafeInteger(rangeOffset) || !Number.isSafeInteger(rangeLength) || rangeOffset < 0 || rangeLength < 0 || rangeOffset + rangeLength > boundary || typeof replacement !== 'string') return resync();
        boundary = rangeOffset;
      }
      // Monaco offsets are UTF-16 code units; assemble from the original
      // snapshot once, rather than copying the whole string for each edit.
      const pieces = [];
      let end = doc.text.length;
      for (const edit of edits) {
        pieces.push(doc.text.slice(edit.rangeOffset + edit.rangeLength, end), edit.text);
        end = edit.rangeOffset;
      }
      pieces.push(doc.text.slice(0, end));
      doc.text = pieces.reverse().join('');
    } else if (!doc) {
      return resync();
    }
    if (doc) {
      doc.version = version;
      if (typeof isDirty === 'boolean') doc.isDirty = isDirty;
      if (text !== undefined) {
        doc.text = text;
      } else if (previousVersion === undefined && changes && changes.length && changes[0].text !== undefined && !changes[0].range) {
        doc.text = changes[0].text;
      }
    }
    this._onDocumentChangeEvent.fire({
      document: this._makeDocumentProxy(uri),
      contentChanges: (changes || []).map((c) => ({
        range: c.range
          ? new VscRange(c.range.start.line, c.range.start.character, c.range.end.line, c.range.end.character)
          : undefined,
        rangeOffset: c.rangeOffset,
        rangeLength: c.rangeLength,
        text: c.text || '',
      })),
      reason: undefined,
    });
    return { id, result: true };
  }

  _handleDocumentClosed(id, params) {
    const { uri } = params;
    const doc = this._textDocuments.get(uri);
    const proxy = doc ? this._makeDocumentProxy(uri) : null;
    if (doc) doc.isClosed = true;
    this._textDocuments.delete(uri);
    if (proxy) this._onDocumentCloseEvent.fire(proxy);
    return { id, result: true };
  }

  _handleDocumentSaved(id, params) {
    const { uri } = params;
    const doc = this._textDocuments.get(uri);
    if (doc) {
      if (doc.isDirty) {
        doc.isDirty = false;
        this._onDocumentChangeEvent.fire({ document: this._makeDocumentProxy(uri), contentChanges: [], reason: undefined });
      }
      this._onDocumentSaveEvent.fire(this._makeDocumentProxy(uri));
    }
    return { id, result: true };
  }

  _handleActiveEditorChanged(id, params) {
    const { uri, languageId } = params;
    let editorId = null;
    for (const [eid, ed] of this._editors) {
      if (ed.uri === uri) { editorId = eid; break; }
    }
    if (uri && !editorId) {
      editorId = `legacy-${uri}`;
      this._editors.set(editorId, {
        id: editorId, uri, selections: [], options: { tabSize: 4, insertSpaces: true, cursorStyle: 1, lineNumbers: 1 }, visibleRanges: [], viewColumn: 1,
        _vscSelections: [new VscSelection(0, 0, 0, 0)]
      });
      this._editorValues.set(editorId, this._createEditorValue(editorId));
    }
    const oldActiveId = this._activeEditorId;
    this._activeEditorId = editorId;
    if (oldActiveId !== editorId) {
      this._onActiveEditorChangeEvent?.fire(editorId ? this._editorValues.get(editorId) : undefined);
    }
    return { id, result: true };
  }

  _handleEditorsDelta(id, params) {
    const { removedEditors, addedEditors, newActiveEditor } = params || {};
    const previousActive = this._editorValues.get(this._activeEditorId);
    const wasInitialized = this._initialEditorsReceived;
    this._initialEditorsReceived = true;
    if (this._pendingStartupFinished) {
      this._pendingStartupFinished = false;
      queueMicrotask(() => this._checkActivationEvents('onStartupFinished'));
    }

    if (removedEditors && Array.isArray(removedEditors)) {
      for (const edId of removedEditors) {
        this._editors.delete(edId);
        this._editorValues.delete(edId);
      }
    }

    if (addedEditors && Array.isArray(addedEditors)) {
      for (const added of addedEditors) {
        const sels = (added.selections || []).map(
          s => new VscSelection(s.anchor?.line ?? 0, s.anchor?.character ?? 0, s.active?.line ?? 0, s.active?.character ?? 0)
        );
        if (!sels.length) sels.push(new VscSelection(0, 0, 0, 0));
        this._editors.set(added.id, {
          id: added.id,
          uri: added.documentUri,
          selections: added.selections || [],
          options: added.options || { tabSize: 4, insertSpaces: true, cursorStyle: 1, lineNumbers: 1 },
          visibleRanges: added.visibleRanges || [],
          viewColumn: added.viewColumn || 1,
          _vscSelections: sels
        });
        this._editorValues.set(added.id, this._createEditorValue(added.id));
      }
    }

    if (removedEditors?.length || addedEditors?.length) {
      this._onVisibleEditorsChangeEvent?.fire([...this._editorValues.values()]);
    }

    if (newActiveEditor !== undefined) {
      this._activeEditorId = newActiveEditor;
      // A restored workbench can reuse both the editor ID and the model ID.
      // Blame providers need to decorate the replacement editor instance.
      const current = this._editorValues.get(newActiveEditor);
      if (previousActive !== current) {
        this._onActiveEditorChangeEvent?.fire(current);
      }
    }

    if (!wasInitialized && this._deferredStartupActivations && this._deferredStartupActivations.size) {
      const pending = [...this._deferredStartupActivations];
      this._deferredStartupActivations.clear();
      for (const extId of pending) {
        this._activateFromEvent(extId, true);
      }
    }

    return { id, result: true };
  }

  _handleEditorPropertiesChanged(id, params) {
    const { editorId, selections, options, visibleRanges } = params || {};
    const ed = this._editors.get(editorId);
    if (!ed) return { id, result: true };

    if (selections) {
      ed.selections = selections.selections || [];
      ed._vscSelections = (selections.selections || []).map(
        s => new VscSelection(s.anchor?.line ?? 0, s.anchor?.character ?? 0, s.active?.line ?? 0, s.active?.character ?? 0)
      );
      if (!ed._vscSelections.length) ed._vscSelections.push(new VscSelection(0, 0, 0, 0));
      this._onSelectionChangeEvent?.fire({
        textEditor: this._editorValues.get(editorId),
        selections: ed._vscSelections,
        kind: selections.source === 'keyboard' ? 1 : selections.source === 'mouse' ? 2 : selections.source === 'api' ? 3 : undefined
      });
    }

    if (options) {
      Object.assign(ed.options, options);
      this._onOptionsChangeEvent?.fire({
        textEditor: this._editorValues.get(editorId),
        options: ed.options
      });
    }

    if (visibleRanges) {
      ed.visibleRanges = visibleRanges;
      this._onVisibleRangesChangeEvent?.fire({
        textEditor: this._editorValues.get(editorId),
        visibleRanges: visibleRanges.map(r => new VscRange(r.start.line, r.start.character, r.end.line, r.end.character))
      });
    }

    return { id, result: true };
  }

  _requestWorkbench(type, payload, timeoutMs = 15000) {
    const requestId = ++this._reqId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingRequests.delete(requestId);
        reject(new Error(type + ' timed out'));
      }, timeoutMs);
      this._pendingRequests.set(requestId, value => {
        clearTimeout(timer);
        resolve(value);
      });
      try {
        this.emit('event', { ...payload, type, requestId });
      } catch (error) {
        clearTimeout(timer);
        this._pendingRequests.delete(requestId);
        reject(error);
      }
    });
  }

  _handleMessageResponse(id, params) {
    const { requestId, value } = params;
    const callback = this._pendingRequests.get(requestId);
    if (callback) {
      this._pendingRequests.delete(requestId);
      callback(value);
    }
    return { id, result: true };
  }

  _handleSetLanguageConfiguration(id, params) {
    const { language, configuration } = params;
    if (language && configuration) {
      this._languageConfigurations.set(language, [configuration]);
      this.emit('event', { type: 'languageConfigurationChanged', language, configuration });
    }
    return { id, result: true };
  }

  _handleFileWatchEvent(id, params) {
    const { watcherId, events } = params;
    const watcher = this._fileWatchers.get(watcherId);
    if (!watcher || !Array.isArray(events)) return { id, result: true };
    for (const event of events) {
      const filePath = event.path;
      if (!this._matchGlob(watcher, filePath)) continue;
      const kind = event.kind;
      const uri = VscUri.file(filePath);
      if (kind === 'created' || kind === 'renamed_to') watcher.onCreate.fire(uri);
      else if (kind === 'modified') watcher.onChange.fire(uri);
      else if (kind === 'deleted' || kind === 'renamed_from') watcher.onDelete.fire(uri);
    }
    return { id, result: true };
  }

  _matchGlob(watcher, filePath) {
    return watcher.roots.some(root => {
      const relative = path.relative(root, filePath);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
      const candidate = watcher.absolute ? filePath : relative;
      return watcher.glob.match(candidate.split(path.sep).join('/'));
    });
  }

  _createEditorValue(editorId) {
    const host = this;
    const value = Object.freeze({
      get document() {
        const ed = host._editors.get(editorId);
        return ed ? host._makeDocumentProxy(ed.uri) : undefined;
      },
      get selection() {
        const ed = host._editors.get(editorId);
        return ed?._vscSelections?.[0] || new VscSelection(0, 0, 0, 0);
      },
      set selection(sel) {
        const ed = host._editors.get(editorId);
        if (ed) {
          ed._vscSelections = [sel];
          host.emit('event', { type: 'trySetSelections', editorId, selections: [{ anchor: { line: sel.anchor.line, character: sel.anchor.character }, active: { line: sel.active.line, character: sel.active.character } }] });
        }
      },
      get selections() {
        const ed = host._editors.get(editorId);
        return ed?._vscSelections || [new VscSelection(0, 0, 0, 0)];
      },
      set selections(sels) {
        const ed = host._editors.get(editorId);
        if (ed) {
          ed._vscSelections = sels;
          host.emit('event', { type: 'trySetSelections', editorId, selections: sels.map(s => ({ anchor: { line: s.anchor.line, character: s.anchor.character }, active: { line: s.active.line, character: s.active.character } })) });
        }
      },
      get options() {
        const ed = host._editors.get(editorId);
        return ed?.options || { tabSize: 4, insertSpaces: true, cursorStyle: 1, lineNumbers: 1 };
      },
      set options(opts) {
        const ed = host._editors.get(editorId);
        if (ed && opts && typeof opts === 'object') {
          Object.assign(ed.options, opts);
          host.emit('event', { type: 'trySetOptions', editorId, options: ed.options });
        }
      },
      get visibleRanges() {
        const ed = host._editors.get(editorId);
        return (ed?.visibleRanges || []).map(r => new VscRange(r.start?.line ?? 0, r.start?.character ?? 0, r.end?.line ?? 0, r.end?.character ?? 0));
      },
      get viewColumn() {
        const ed = host._editors.get(editorId);
        return ed?.viewColumn || 1;
      },
      async edit(callback, options = {}) {
        const doc = this.document;
        if (!doc || doc.isClosed) return false;
        const version = doc.version;
        const edits = [];
        let eol;
        let finished = false;
        const check = () => {
          if (finished) throw new Error('TextEditorEdit is only valid during the edit callback');
        };
        const add = (location, text, forceMoveMarkers) => {
          check();
          if (typeof text !== 'string') throw new TypeError('Expected text');
          edits.push({ range: editorRange(doc, location), text, forceMoveMarkers });
        };
        try {
          callback({
            replace: (location, text) => add(location, text, false),
            insert: (position, text) => add(position, text, true),
            delete: range => add(range, '', true),
            setEndOfLine(value) {
              check();
              if (value !== 1 && value !== 2) throw new TypeError('Invalid end of line');
              eol = value;
            },
          });
        } finally {
          finished = true;
        }
        if (!edits.length && eol === undefined) return true;
        const ranges = edits.map(edit => edit.range).sort((a, b) =>
          a.start.compareTo(b.start) || a.end.compareTo(b.end));
        if (ranges.some((range, i) => i && range.start.isBefore(ranges[i - 1].end))) {
          throw new Error('Overlapping ranges are not allowed');
        }
        // The workbench sends versioned documentChanged events. Applying the
        // edits optimistically here would update offsets and versions twice.
        return await host._requestWorkbench('tryEditorEdit', { windowId: host._activeWindowId, editorId, version, edits, eol, options }) === true;
      },
      async insertSnippet(snippet, location, options = {}) {
        const doc = this.document;
        if (!doc || doc.isClosed) return false;
        const locations = location === undefined ? this.selections : Array.isArray(location) ? location : [location];
        if (!locations.length) return false;
        const ranges = locations.map(item => editorRange(doc, item));
        return await host._requestWorkbench('tryInsertSnippet', {
          windowId: host._activeWindowId, editorId, version: doc.version, template: snippet.value, ranges, options,
        }) === true;
      },
      setDecorations(decorationType, ranges) {
        const key = decorationType?.key || decorationType;
        const serialized = (ranges || []).map(r => {
          if (r.range) return { range: r.range, renderOptions: r.renderOptions, hoverMessage: r.hoverMessage };
          return { range: r };
        });
        host.emit('event', { type: 'trySetDecorations', editorId, key, ranges: serialized });
      },
      revealRange(range, revealType) {
        host.emit('event', { type: 'tryRevealRange', editorId, range: { start: { line: range.start.line, character: range.start.character }, end: { line: range.end.line, character: range.end.character } }, revealType: revealType || 0 });
      },
      show() {},
      hide() {},
    });
    return value;
  }

  _handleSetConfiguration(id, params) {
    if (Array.isArray(params?.scopes)) {
      // Replace the snapshot so removing a folder override restores the inherited value.
      const next = new Map(params.scopes.map(({ folder, settings }) => [
        folder, Object.fromEntries(Object.entries(settings ?? {}).filter(([key]) => !isTelemetrySetting(key))),
      ]));
      const changed = new Set();
      for (const folder of new Set([...this._configurationScopes.keys(), ...next.keys()])) {
        const before = this._configurationScopes.get(folder) ?? {};
        const after = next.get(folder) ?? {};
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
          if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed.add(key);
        }
      }
      this._configurationScopes = next;
      if (changed.size) this._onConfigChangeEvent.fire({
        affectsConfiguration: section => [...changed].some(key => key === section || key.startsWith(section + '.')),
      });
    }
    if (params && params.settings) {
      for (const [k, v] of Object.entries(params.settings)) {
        if (!isTelemetrySetting(k)) { this._configuration.set(k, v); }
      }
      this._onConfigChangeEvent?.fire({
        affectsConfiguration: (section) => {
          return Object.keys(params.settings).some((k) => k === section || k.startsWith(section + '.'));
        },
      });
    }
    return { id, result: true };
  }

  _handleProvideCompletionItems(id, params) {
    return this._invokeProviders('completion', id, params);
  }
  _handleProvideHover(id, params) {
    return this._invokeProviders('hover', id, params);
  }
  _handleProvideDefinition(id, params) {
    return this._invokeProviders('definition', id, params);
  }
  _handleProvideReferences(id, params) {
    return this._invokeProviders('references', id, params);
  }
  _handleProvideDocumentSymbols(id, params) {
    return this._invokeProviders('documentSymbol', id, params);
  }

  _handleProvideRename(id, params) {
    const providers = this._providers.rename || [];
    if (!providers.length) return { id, result: null };
    const doc = this._makeDocumentProxy(
      params.uri || params.textDocument?.uri,
      params.languageId || params.textDocument?.languageId,
      params.version || params.textDocument?.version,
    );
    const pos = params.position
      ? new VscPosition(params.position.line, params.position.character)
      : new VscPosition(0, 0);
    const token = { isCancellationRequested: false, onCancellationRequested: noopEvent };
    const newName = params.newName || '';
    const promises = providers
      .filter((p) => this._matchSelector(p.selector, doc))
      .map((p) => {
        try {
          return Promise.resolve(p.provider.provideRenameEdits(doc, pos, newName, token));
        } catch (e) {
          return Promise.resolve(null);
        }
      });
    Promise.all(promises)
      .then((results) => {
        const edits = [];
        for (const r of results) {
          if (!r) continue;
          if (r._edits)
            edits.push(
              ...r._edits.map((e) => ({ uri: e.uri?.toString?.() || '', range: e.range, newText: e.newText })),
            );
        }
        this.emit('event', { id, result: { edits } });
      })
      .catch((e) => this.emit('event', { id, error: e.message }));
    return undefined;
  }

  _handlePrepareRename(id, params) {
    const providers = this._providers.rename || [];
    if (!providers.length) return { id, result: null };
    const doc = this._makeDocumentProxy(
      params.uri || params.textDocument?.uri,
      params.languageId || params.textDocument?.languageId,
      params.version || params.textDocument?.version,
    );
    const pos = params.position
      ? new VscPosition(params.position.line, params.position.character)
      : new VscPosition(0, 0);
    const token = { isCancellationRequested: false, onCancellationRequested: noopEvent };
    const provider = providers.find((p) => this._matchSelector(p.selector, doc));
    if (!provider || !provider.provider.prepareRename) return { id, result: null };
    Promise.resolve(provider.provider.prepareRename(doc, pos, token))
      .then((r) => {
        if (!r) return this.emit('event', { id, result: null });
        if (r.range) this.emit('event', { id, result: { range: r.range, placeholder: r.placeholder || '' } });
        else this.emit('event', { id, result: { range: r, placeholder: '' } });
      })
      .catch((e) => this.emit('event', { id, error: e.message }));
    return undefined;
  }

  _handleListExtensions(id) {
    const list = [];
    for (const [extId, ext] of this._extensions) {
      list.push({ id: extId, name: ext.manifest.name, version: ext.manifest.version, activated: ext.activated });
    }
    return { id, result: list };
  }

  _handleGetDiagnostics(id, params) {
    const uri = params && params.uri;
    if (uri) return { id, result: this._diagnostics.get(uri) || [] };
    const all = [];
    for (const [u, diags] of this._diagnostics) {
      all.push([u, diags]);
    }
    return { id, result: all };
  }

  _handleGetProviderCapabilities(id) {
    return { id, result: this._providerCapabilities() };
  }

  _providerCapabilities() {
    const capabilities = {};
    for (const [kind, providers] of Object.entries(this._providers)) {
      if (providers.length > 0) {
        capabilities[kind] = providers.map((p) => ({
          selector: p.selector,
          extensionId: p.extensionId,
          displayName: p.displayName,
          ...(p.providerId !== undefined ? { providerId: p.providerId } : {}),
          ...(p.documentWide ? { documentWide: true } : {}),
          ...(p.triggerCharacters?.length ? { triggerCharacters: p.triggerCharacters } : {}),
        }));
      }
    }
    return capabilities;
  }

  _commandIds() {
    const registered = new Set(this._commands.keys());
    for (const { manifest } of this._extensions.values()) {
      for (const command of manifest.commandIds) registered.add(command);
    }
    return registered;
  }

  _handleGetExtensionState(id) {
    const commands = [...this._commandIds()];
    const webviewViewProviders = this._webviewViewProviders ? [...this._webviewViewProviders.keys()] : [];
    const customEditorProviders = this._customEditorProviders ? [...this._customEditorProviders.keys()] : [];
    const virtualDocumentSchemes = [...this._textContentProviders.keys()];
    const treeDataProviders = Array.from(this._treeProviders, ([viewId, { canSelectMany }]) => ({ viewId, canSelectMany }));
    return {
      id,
      result: {
        commands, webviewViewProviders, customEditorProviders, virtualDocumentSchemes, treeDataProviders,
        providerCapabilities: this._providerCapabilities(),
        // Restored windows may attach after activation. Only send live registrations,
        // never replay the events (commands, messages, panels) that created them.
        statusBarItems: [...this._visibleStatusBarItems.values()],
        fileWatches: Array.from(this._fileWatchers.values(), watcher => watcher.registration),
        languageConfigurations: Array.from(this._languageConfigurations, ([language, configs]) =>
          ({ language, configuration: configs.at(-1) })),
        decorationTypes: Array.from(this._decorationTypes, ([key, options]) => ({ key, options })),
      },
    };
  }

  _handleResetPanels(id) {
    if (this._webviewPanels) {
      for (const [panelId, panel] of this._webviewPanels) {
        if (panel && panel._disposeEmitter) {
          panel._disposeEmitter.fire();
          panel._disposeEmitter.dispose();
        }
        if (panel && panel._messageEmitter) panel._messageEmitter.dispose();
        if (panel && panel._viewStateEmitter) panel._viewStateEmitter.dispose();
      }
      this._webviewPanels.clear();
    }
    if (this._webviewViews) {
      for (const [handle, entry] of this._webviewViews) {
        entry.disposeEmitter.emit('dispose');
      }
      this._webviewViews.clear();
    }
    return { id, result: true };
  }

  _handleResolveWebviewView(id, params) {
    const { viewId, webviewHandle } = params;
    const provider = this._webviewViewProviders?.get(viewId);
    if (!provider) return { id, error: `no provider for ${viewId}` };

    const messageEmitter = new (require('events').EventEmitter)();
    const disposeEmitter = new (require('events').EventEmitter)();
    const visibilityEmitter = new (require('events').EventEmitter)();
    let _html = '';
    let _visible = true;
    let _options = { enableScripts: true, enableForms: false, localResourceRoots: [] };
    const host = this;
    const RESOURCE_AUTHORITY = 'vscode-resource.vscode-cdn.net';

    const webviewView = {
      get viewType() { return viewId; },
      _handle: webviewHandle,
      title: params.title || '',
      description: '',
      badge: undefined,
      webview: {
        get options() { return _options; },
        set options(v) { _options = { ..._options, ...v }; },
        get html() { return _html; },
        set html(v) {
          _html = v;
          host.emit('event', { type: 'webviewViewHtmlUpdate', webviewHandle, html: inlineWebviewResources(v) });
        },
        onDidReceiveMessage: (listener) => {
          messageEmitter.on('message', listener);
          return { dispose() { messageEmitter.removeListener('message', listener); } };
        },
        postMessage(msg) {
          host.emit('event', { type: 'webviewViewPostMessage', webviewHandle, message: msg });
          return Promise.resolve(true);
        },
        asWebviewUri(localUri) {
          if (!localUri) return localUri;
          const u = typeof localUri === 'string' ? localUri : (localUri.toString ? localUri.toString() : String(localUri));
          const scheme = localUri.scheme || 'file';
          const authority = localUri.authority || '';
          const uriPath = localUri.path || '';
          const nativePath = localUri.fsPath || uriPathToFsPath(uriPath) || '';
          if (scheme === 'http' || scheme === 'https') return localUri;
          const imgMimes = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon' };
          const ext = path.extname(nativePath).toLowerCase();
          if (imgMimes[ext]) {
            try {
              const dataUri = `data:${imgMimes[ext]};base64,${fs.readFileSync(nativePath).toString('base64')}`;
              return { scheme: 'data', authority: '', path: dataUri.slice(5), query: '', fragment: '', fsPath: nativePath, toString() { return dataUri; }, with(change) { return { ...this, ...change }; }, toJSON() { return { $mid: 1, scheme: 'data', path: this.path }; } };
            } catch {}
          }
          return {
            scheme: 'https',
            authority: `${scheme}+${authority}.${RESOURCE_AUTHORITY}`,
            path: uriPath,
            query: localUri.query || '',
            fragment: localUri.fragment || '',
            fsPath: nativePath,
            toString() { return `https://${this.authority}${encodeUriComponent(this.path, 'path')}`; },
            with(change) { return { ...this, ...change }; },
            toJSON() { return { scheme: this.scheme, authority: this.authority, path: this.path }; },
          };
        },
        cspSource: `https://*.${RESOURCE_AUTHORITY} 'self' http://localhost:* *`,
      },
      get visible() { return _visible; },
      onDidChangeVisibility: (listener) => {
        visibilityEmitter.on('change', listener);
        return { dispose() { visibilityEmitter.removeListener('change', listener); } };
      },
      onDispose: (listener) => {
        disposeEmitter.on('dispose', listener);
        return { dispose() { disposeEmitter.removeListener('dispose', listener); } };
      },
      dispose() { disposeEmitter.emit('dispose'); },
      show(preserveFocus) {
        host.emit('event', { type: 'webviewViewShow', webviewHandle, preserveFocus });
      },
    };

    if (!this._webviewViews) this._webviewViews = new Map();
    this._webviewViews.set(webviewHandle, { view: webviewView, messageEmitter, disposeEmitter, visibilityEmitter });

    try {
      provider.resolveWebviewView(webviewView, { state: params.state }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
    } catch (e) {
      log(`resolveWebviewView error (${viewId}): ${e.message}`);
    }
    return { id, result: { resolved: true } };
  }

  _handleWebviewViewMessage(id, params) {
    const entry = this._webviewViews?.get(params.webviewHandle);
    if (entry) entry.messageEmitter.emit('message', params.message);
    return { id, result: true };
  }

  _handleWebviewViewVisible(id, params) {
    const entry = this._webviewViews?.get(params.webviewHandle);
    if (entry) entry.visibilityEmitter.emit('change', params.visible);
    return { id, result: true };
  }

  _handleWebviewViewDispose(id, params) {
    const entry = this._webviewViews?.get(params.webviewHandle);
    if (entry) {
      entry.disposeEmitter.emit('dispose');
      this._webviewViews.delete(params.webviewHandle);
    }
    return { id, result: true };
  }

  _handleWebviewMessage(id, params) {
    const panel = [...(this._webviewPanels?.values?.() || [])].find(p => p?._panelId === params.panelId);
    if (panel && panel._messageEmitter) panel._messageEmitter.fire(params.message);
    return { id, result: true };
  }

  _handleWebviewPanelClosed(id, params) {
    const panel = [...(this._webviewPanels?.values?.() || [])].find(p => p?._panelId === params.panelId);
    if (panel) {
      if (panel._disposeEmitter) {
        panel._disposeEmitter.fire();
        panel._disposeEmitter.dispose();
      }
      if (panel._messageEmitter) panel._messageEmitter.dispose();
      if (panel._viewStateEmitter) panel._viewStateEmitter.dispose();
      this._webviewPanels.delete(params.panelId);
    }
    return { id, result: true };
  }

  _invokeProviders(kind, id, params) {
    const providers = this._providers[kind] || [];
    const formatting = kind === 'formatting' || kind === 'rangeFormatting';
    if (!providers.length && !formatting) {
      const empty =
        kind === 'hover' ||
        kind === 'definition' ||
        kind === 'typeDefinition' ||
        kind === 'implementation' ||
        kind === 'declaration'
          ? null
          : [];
      return { id, result: kind === 'completion' ? { items: [] } : empty };
    }
    const uri = params.uri || params.textDocument?.uri;
    if (uri && !this._textDocuments.has(uri)) {
      const langId = params.languageId || params.textDocument?.languageId || 'plaintext';
      const ver = params.version || params.textDocument?.version || 1;
      this._textDocuments.set(uri, { uri, languageId: langId, version: ver, text: '' });
      if (uri.startsWith('file://')) {
        try {
          const filePath = uri.startsWith('file:///') ? uri.slice(7) : uri.slice(5);
          if (fs.existsSync(filePath)) {
            this._textDocuments.get(uri).text = fs.readFileSync(filePath, 'utf-8');
          }
        } catch {}
      }
      this._onDocumentEvent.fire(this._makeDocumentProxy(uri));
      log(`[providers] auto-synced document for ${kind}: ${uri} (${this._textDocuments.get(uri).text.length} chars)`);
    }
    const doc = this._makeDocumentProxy(
      uri,
      params.languageId || params.textDocument?.languageId,
      params.version || params.textDocument?.version,
    );
    const pos = params.position
      ? new VscPosition(params.position.line, params.position.character)
      : new VscPosition(0, 0);
    const token = { isCancellationRequested: false, onCancellationRequested: noopEvent };

    const providerFnMap = {
      completion: (p) =>
        p.provideCompletionItems(doc, pos, token, {
          triggerKind: typeof params.triggerKind === 'number' ? params.triggerKind : 0,
          triggerCharacter: params.triggerCharacter,
        }),
      hover: (p) => p.provideHover(doc, pos, token),
      definition: (p) => p.provideDefinition(doc, pos, token),
      typeDefinition: (p) => p.provideTypeDefinition(doc, pos, token),
      implementation: (p) => p.provideImplementation(doc, pos, token),
      declaration: (p) => p.provideDeclaration(doc, pos, token),
      references: (p) => p.provideReferences(doc, pos, { includeDeclaration: true }, token),
      documentSymbol: (p) => p.provideDocumentSymbols(doc, token),
      codeAction: (p) => {
        const range = params.range
          ? new VscRange(
              params.range.start.line,
              params.range.start.character,
              params.range.end.line,
              params.range.end.character,
            )
          : new VscRange(pos, pos);
        const diagnostics = (params.context?.diagnostics || []).map((d) => ({
          range: d.range
            ? new VscRange(d.range.start.line, d.range.start.character, d.range.end.line, d.range.end.character)
            : undefined,
          message: d.message || '',
          severity: d.severity,
          source: d.source,
          code: d.code,
          relatedInformation: d.relatedInformation || [],
          tags: d.tags || [],
        }));
        return p.provideCodeActions(
          doc,
          range,
          { diagnostics, triggerKind: params.context?.triggerKind || 1, only: params.context?.only },
          token,
        );
      },
      codeLens: (p) => p.provideCodeLenses(doc, token),
      formatting: (p) =>
        p.provideDocumentFormattingEdits(doc, params.options || { tabSize: 4, insertSpaces: true }, token),
      rangeFormatting: (p) => {
        const range = params.range
          ? new VscRange(
              params.range.start.line,
              params.range.start.character,
              params.range.end.line,
              params.range.end.character,
            )
          : new VscRange(0, 0, 0, 0);
        return p.provideDocumentRangeFormattingEdits(
          doc,
          range,
          params.options || { tabSize: 4, insertSpaces: true },
          token,
        );
      },
      signatureHelp: (p) => p.provideSignatureHelp(doc, pos, token, { triggerKind: 1, isRetrigger: false }),
      documentHighlight: (p) => p.provideDocumentHighlights(doc, pos, token),
      documentLink: (p) => p.provideDocumentLinks(doc, token),
      foldingRange: (p) => p.provideFoldingRanges(doc, {}, token),
      selectionRange: (p) => {
        const positions = params.positions
          ? params.positions.map((pp) => new VscPosition(pp.line, pp.character))
          : [pos];
        return p.provideSelectionRanges(doc, positions, token);
      },
      inlayHint: (p) => {
        const range = params.range
          ? new VscRange(
              params.range.start.line,
              params.range.start.character,
              params.range.end.line,
              params.range.end.character,
            )
          : new VscRange(0, 0, doc.lineCount, 0);
        return p.provideInlayHints(doc, range, token);
      },
      color: (p) => p.provideDocumentColors(doc, token),
      semanticTokens: (p) => p.provideDocumentSemanticTokens(doc, token),
      workspaceSymbol: (p) => p.provideWorkspaceSymbols(params.query || '', token),
    };

    const callFn = providerFnMap[kind];
    if (!callFn) return { id, result: null };

    // A formatter owns the entire edit set. Never merge another provider's
    // edits, even if the selected provider returns no changes or fails.
    if (formatting) {
      const selected = providers.find(p =>
        (params.providerId === undefined || p.providerId === params.providerId)
        && (params.extensionId === undefined || p.extensionId === params.extensionId)
        && this._matchSelector(p.selector, doc));
      if (!selected) {
        return { id, error: 'The selected formatter is no longer available.' };
      }
      Promise.resolve()
        .then(() => callFn(selected.provider))
        .then(edits => (edits ?? []).map(({ range, newText }) => ({ range, newText })))
        .then(result => this.emit('event', { id, result }))
        .catch(error => this.emit('event', { id, error: error?.message || String(error) }));
      return undefined;
    }

    const matchingProviders = providers.filter(p => this._matchSelector(p.selector, doc)
      && (kind !== 'hover' || params.documentWide === undefined || p.documentWide === params.documentWide)
      && (kind !== 'completion' || params.triggerKind !== 1 || !params.triggerCharacter
        || p.triggerCharacters?.includes(params.triggerCharacter)));
    const promises = matchingProviders.map(p => {
        try {
          return Promise.resolve(callFn(p.provider)).catch(() => null);
        } catch (e) {
          return Promise.resolve(null);
        }
      });

    Promise.all(promises)
      .then((results) => {
        let merged =
          kind === 'completion'
            ? { items: [] }
            : kind === 'hover' ||
                kind === 'definition' ||
                kind === 'typeDefinition' ||
                kind === 'implementation' ||
                kind === 'declaration' ||
                kind === 'signatureHelp'
              ? null
              : [];
        for (const [index, r] of results.entries()) {
          if (!r) continue;
          if (kind === 'completion') {
            const items = Array.isArray(r) ? r : r.items || [];
            if (r.isIncomplete) merged.isIncomplete = true;
            merged.items.push(...items.map(serializeCompletionItem));
          } else if (kind === 'hover') {
            const extensionId = matchingProviders[index].extensionId;
            const hover = serializeHover(r, this._extensions.get(extensionId)?.manifest.commandIds ?? []);
            if (!merged) merged = hover;
            else merged.contents.push(...hover.contents);
          } else if (kind === 'documentSymbol') {
            const items = Array.isArray(r) ? r : [];
            merged = (merged || []).concat(items.map(serializeDocumentSymbol));
          } else if (kind === 'codeAction') {
            const items = Array.isArray(r) ? r : [];
            merged = (merged || []).concat(
              items.map((a) => ({
                title: a.title,
                kind: typeof a.kind === 'string' ? a.kind : a.kind?.value,
                diagnostics: a.diagnostics || [],
                isPreferred: a.isPreferred || false,
                edit: a.edit
                  ? {
                      edits: (a.edit._edits || []).map((e) => ({
                        uri: e.uri?.toString?.() || '',
                        range: e.range,
                        newText: e.newText,
                      })),
                    }
                  : undefined,
                command: a.command,
              })),
            );
          } else if (kind === 'codeLens') {
            const items = Array.isArray(r) ? r : [];
            merged = (merged || []).concat(items.map((l) => ({ range: l.range, command: l.command })));
          } else if (kind === 'signatureHelp') {
            merged = r
              ? {
                  signatures: (r.signatures || []).map((s) => ({
                    label: s.label,
                    documentation: s.documentation,
                    parameters: s.parameters,
                  })),
                  activeSignature: r.activeSignature ?? 0,
                  activeParameter: r.activeParameter ?? 0,
                }
              : null;
          } else if (kind === 'documentHighlight') {
            const items = Array.isArray(r) ? r : [];
            merged = (merged || []).concat(items.map((h) => ({ range: h.range, kind: h.kind ?? 0 })));
          } else if (kind === 'documentLink') {
            const items = Array.isArray(r) ? r : [];
            merged = (merged || []).concat(
              items.map((l) => ({ range: l.range, target: l.target?.toString?.() || '' })),
            );
          } else if (kind === 'foldingRange') {
            const items = Array.isArray(r) ? r : [];
            merged = (merged || []).concat(items.map((f) => ({ start: f.start, end: f.end, kind: f.kind })));
          } else if (kind === 'selectionRange') {
            merged = Array.isArray(r) ? r.map(serializeSelectionRange) : merged;
          } else if (kind === 'inlayHint') {
            const items = Array.isArray(r) ? r : [];
            merged = (merged || []).concat(
              items.map((h) => ({
                position: h.position,
                label: typeof h.label === 'string' ? h.label : h.label?.map?.((p) => ({ value: p.value || '' })) || '',
                kind: h.kind,
                paddingLeft: h.paddingLeft,
                paddingRight: h.paddingRight,
              })),
            );
          } else if (kind === 'color') {
            const items = Array.isArray(r) ? r : [];
            merged = (merged || []).concat(
              items.map((c) => ({
                range: c.range,
                color: { red: c.color.red, green: c.color.green, blue: c.color.blue, alpha: c.color.alpha },
              })),
            );
          } else if (kind === 'semanticTokens') {
            if (r && r.data) merged = { data: Array.from(r.data), resultId: r.resultId };
          } else if (kind === 'workspaceSymbol') {
            const items = Array.isArray(r) ? r : [];
            merged = (merged || []).concat(
              items.map((s) => ({ name: s.name, kind: s.kind, location: serializeLocation(s.location) })),
            );
          } else {
            // Definition providers may return either Location or LocationLink[],
            // including a mixture across providers. Keep every valid result.
            merged = (merged || []).concat((Array.isArray(r) ? r : [r]).map(serializeLocation).filter(Boolean));
          }
        }
        this.emit('event', { id, result: merged });
      })
      .catch((e) => {
        this.emit('event', { id, error: e.message });
      });
    return undefined;
  }

  _matchSelector(selector, doc) {
    return selector == null || selectorScore(selector, doc) > 0;
  }

  async _readVirtualDocument(uri, provider) {
    const key = uri.toString();
    const text = await provider.provideTextDocumentContent(uri, { isCancellationRequested: false, onCancellationRequested: noopEvent });
    if (typeof text !== 'string') throw new Error('No content for ' + key);
    const previous = this._textDocuments.get(key);
    this._storeDocument(key, { text, languageId: previous?.languageId || 'plaintext', version: previous ? previous.version + Number(text !== previous.text) : 1 });
    return this._makeDocumentProxy(key);
  }

  _storeDocument(uri, fields) {
    const document = this._textDocuments.get(uri);
    if (document) Object.assign(document, fields);
    else this._textDocuments.set(uri, { uri, ...fields });
  }

  _makeDocumentProxy(uri, fallbackLanguageId, fallbackVersion) {
    const stored = this._textDocuments.get(uri);
    if (stored?.apiDocument) return stored.apiDocument;
    let cachedText;
    let lines, offsets, eol;
    const getText = () => stored?.text ?? '';
    const getLines = () => {
      const text = getText();
      if (text !== cachedText) {
        cachedText = text;
        lines = [];
        offsets = [0];
        eol = 1;
        for (const match of text.matchAll(/\r\n|\r|\n/g)) {
          if (lines.length === 0 && match[0] === '\r\n') eol = 2;
          lines.push(text.slice(offsets[lines.length], match.index));
          offsets.push(match.index + match[0].length);
        }
        lines.push(text.slice(offsets[lines.length]));
      }
      return lines;
    };
    const validatePosition = pos => {
      const last = getLines().length - 1;
      if (pos.line < 0) return new VscPosition(0, 0);
      if (pos.line > last) return new VscPosition(last, lines[last].length);
      const character = Math.min(lines[pos.line].length, Math.max(0, pos.character));
      return pos instanceof VscPosition && pos.character === character ? pos : new VscPosition(pos.line, character);
    };
    const offsetAt = pos => {
      const valid = validatePosition(pos);
      return offsets[valid.line] + valid.character;
    };
    const parsedUri = VscUri.parse(uri || 'file:///untitled');
    const document = {
      uri: parsedUri,
      fileName: parsedUri?.fsPath || (uri ? uri.replace(/^file:\/\//, '') : ''),
      get languageId() { return stored?.languageId || fallbackLanguageId || 'plaintext'; },
      get version() { return stored?.version || fallbackVersion || 1; },
      get lineCount() { return getLines().length; },
      getText: (range) => {
        const text = getText();
        if (!range) return text;
        return text.slice(offsetAt(range.start), offsetAt(range.end));
      },
      getWordRangeAtPosition: (pos, regex) => {
        const line = getLines()[pos.line] || '';
        const source = regex ? regex.source : '\\w+';
        const flags = regex ? (regex.flags.includes('g') ? regex.flags : regex.flags + 'g') : 'g';
        const re = new RegExp(source, flags);
        if (regex && new RegExp(source, flags).test('')) throw new Error('Word pattern must not match empty text');
        let m;
        while ((m = re.exec(line)) !== null) {
          if (!m[0].length) throw new Error('Word pattern must not match empty text');
          if (m.index <= pos.character && pos.character <= m.index + m[0].length) {
            return new VscRange(pos.line, m.index, pos.line, m.index + m[0].length);
          }
          if (!re.global) break;
        }
        return undefined;
      },
      lineAt: (lineOrPos) => {
        const ln = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
        if (!Number.isInteger(ln) || ln < 0 || ln >= getLines().length) throw new RangeError('Invalid line number');
        const t = lines[ln];
        const range = new VscRange(ln, 0, ln, t.length);
        const first = t.search(/\S/);
        return {
          lineNumber: ln, text: t, range,
          rangeIncludingLineBreak: ln + 1 < lines.length ? new VscRange(ln, 0, ln + 1, 0) : range,
          firstNonWhitespaceCharacterIndex: first < 0 ? t.length : first,
          isEmptyOrWhitespace: first < 0,
        };
      },
      offsetAt,
      positionAt(offset) {
        getLines();
        offset = Math.max(0, Math.floor(offset));
        let low = 0, high = offsets.length;
        while (low + 1 < high) {
          const mid = (low + high) >>> 1;
          if (offsets[mid] <= offset) low = mid;
          else high = mid;
        }
        return new VscPosition(low, Math.min(lines[low].length, offset - offsets[low]));
      },
      validateRange(range) {
        const start = validatePosition(range.start), end = validatePosition(range.end);
        return start === range.start && end === range.end ? range : new VscRange(start, end);
      },
      validatePosition,
      get isDirty() { return !!stored?.isDirty; },
      isUntitled: parsedUri.scheme === 'untitled',
      get isClosed() { return !!stored?.isClosed; },
      get eol() { getLines(); return eol; },
      save: async () => !!(await _vscodeShim.workspace.save(parsedUri)),
    };
    if (stored) stored.apiDocument = document;
    return document;
  }

  async _resolveCommand(command) {
    let contributed = false;
    if (!this._commands.has(command)) {
      for (const id of this._activationOwners().events.get(`onCommand:${command}`) ?? []) {
        contributed = true;
        if (this._failedExtensions.has(id)) throw this._failedExtensions.get(id);
        await this._activateExtension(id);
        if (this._commands.has(command)) break;
      }
    }
    // Some extensions finish discovering Git and registering their commands
    // after activate() returns. Do not delay unrelated workbench commands.
    if (contributed && !this._commands.has(command)) {
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer);
          this.off('event', onRegistration);
          resolve();
        };
        const onRegistration = event => {
          if (event.type === 'commandRegistered' && event.commandId === command) finish();
        };
        const timer = setTimeout(finish, 3000);
        this.on('event', onRegistration);
      });
    }
    return this._commands.get(command);
  }

  async _workspaceContains(root, pattern, glob, checks) {
    if (!glob) {
      await fs.promises.access(path.join(root, pattern));
      return true;
    }
    // Recursive misses can walk an entire repository. Share the two slots
    // across all extensions and transfer each released slot to the next waiter.
    if (this._activeWorkspaceScans < 2) this._activeWorkspaceScans++;
    else await new Promise(resolve => this._workspaceScanQueue.push(resolve));
    try {
      if (this._workspaceChecks.get(root) !== checks) return false;
      for await (const _ of new Bun.Glob(pattern).scan({ cwd: root, dot: true, onlyFiles: false })) {
        return true;
      }
      return false;
    } finally {
      const next = this._workspaceScanQueue.shift();
      if (next) next();
      else this._activeWorkspaceScans--;
    }
  }

  async _activateForWorkspace(id, ext, roots) {
    const generation = ext.startupGeneration;
    const current = () => generation === ext.startupGeneration && this._extensions.get(id) === ext && !this._shuttingDown;
    const exact = [], globs = [];
    for (const event of ext.manifest.activationEvents) {
      if (!event.startsWith('workspaceContains:')) continue;
      const pattern = event.slice('workspaceContains:'.length).replaceAll('\\', '/');
      if (!pattern || path.isAbsolute(pattern) || pattern.split('/').includes('..')) continue;
      (/[*?{[]/.test(pattern) ? globs : exact).push(pattern);
    }
    const folders = roots.map(root => [root, this._workspaceChecks.get(root)]);
    // A fixed marker in any folder can avoid scanning all the other folders.
    for (const patterns of [exact, globs]) {
      for (const pattern of patterns) {
        for (const [root, checks] of folders) {
          if (!current()) return false;
          if (ext.activated) return true;
          if (!checks || this._workspaceChecks.get(root) !== checks) continue;
          // Share only in-flight work. A later startup request must be able
          // to discover markers created since an earlier negative result.
          let pending = checks.get(pattern);
          if (!pending) {
            pending = this._workspaceContains(root, pattern, patterns === globs, checks)
              .catch(() => false).finally(() => checks.delete(pattern));
            checks.set(pattern, pending);
          }
          if (await pending && this._workspaceChecks.get(root) === checks && current()) {
            await this._activateExtension(id);
            return true;
          }
        }
      }
    }
    return false;
  }

  // _readManifest includes implicit command/language/view events. Rebuild on
  // catalog changes only, preserving owner order even for in-place reloads.
  _activationOwners() {
    if (this._activationIndex) return this._activationIndex;
    const events = new Map(), workspace = [];
    for (const [id, { manifest }] of this._extensions) {
      let checksWorkspace = false;
      for (const event of manifest.activationEvents) {
        if (event.startsWith('workspaceContains:')) checksWorkspace = true;
        if (!events.has(event)) events.set(event, []);
        events.get(event).push(id);
      }
      if (checksWorkspace) workspace.push(id);
    }
    return this._activationIndex = { events, workspace };
  }

  // The initial catalog, the editor barrier and the workbench handshake can
  // all request the same startup module. Start one per turn, without waiting
  // for its async activate() to finish or blocking a command or dependency.
  _queueStartup(id) {
    if (this._shuttingDown) return Promise.reject(new Error(`Startup activation cancelled for ${id}`));
    const running = this._activationPromises.get(id);
    if (running) return running;
    let task = this._startupQueue.get(id);
    if (!task) {
      task = Promise.withResolvers();
      this._startupQueue.set(id, task);
      this._scheduleStartup();
    }
    return task.promise;
  }

  _scheduleStartup() {
    if (this._startupScheduled || !this._startupQueue.size) return;
    this._startupScheduled = true;
    setImmediate(() => {
      this._startupScheduled = false;
      const next = this._startupQueue.entries().next().value;
      if (!next) return;
      const [id, task] = next;
      this._startupQueue.delete(id);
      task.resolve(this._activateExtension(id, null));
      this._scheduleStartup();
    });
  }

  _cancelStartup(id) {
    // Reload preserves the public extension object. Invalidate its pending
    // markers without aborting file checks shared with other extensions.
    const ext = this._extensions.get(id);
    if (ext) ext.startupGeneration++;
    this._deferredStartupActivations?.delete(id);
    this._startupQueue.get(id)?.reject(new Error(`Startup activation cancelled for ${id}`));
    this._startupQueue.delete(id);
  }

  _activateFromEvent(id, background) {
    if (this._shuttingDown || this._extensions.get(id)?.activated || this._activationPromises.has(id) ||
        this._failedExtensions.has(id) || (background && this._startupQueue.has(id))) return;
    const activation = background ? this._queueStartup(id) : this._activateExtension(id);
    activation.catch(error => log(`activation error (${id}): ${error.message}`));
  }

  _checkActivationEvents(event) {
    if (event === 'onStartupFinished') {
      this._startupFinished = true;
      this._deferredStartupActivations?.clear();
    }
    const { events } = this._activationOwners();
    if (event !== '*') {
      let owners = events.get(event);
      const generic = event.startsWith('onLanguage:') && events.get('onLanguage');
      // Generic and language-specific providers can compete. Keep the
      // catalog order across both lists, even if a plugin declares both.
      if (generic) {
        owners = owners ? [...new Set([...owners, ...generic])].sort((a, b) =>
          this._extensions.get(a).catalogOrder - this._extensions.get(b).catalogOrder) : generic;
      }
      for (const id of owners ?? []) this._activateFromEvent(id, event === 'onStartupFinished');
    }
    for (const id of events.get('*') ?? []) this._activateFromEvent(id, true);
  }

  _readManifest(extensionPath) {
    const pkgPath = path.join(extensionPath, 'package.json');
    if (!fs.existsSync(pkgPath)) throw new Error(`no package.json at ${extensionPath}`);
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    const commands = raw.contributes?.commands;
    const commandIds = raw.main || raw.browser
      ? (Array.isArray(commands) ? commands : [commands]).map(entry => entry?.command).filter(id => typeof id === 'string' && id)
      : [];
    const publisher = raw.publisher || 'unknown';
    const name = raw.name || path.basename(extensionPath);
    const events = new Set(Array.isArray(raw.activationEvents) ? raw.activationEvents.filter(e => typeof e === 'string') : []);
    if (raw.main || raw.browser) {
      for (const command of commandIds) events.add(`onCommand:${command}`);
      for (const language of raw.contributes?.languages ?? []) {
        if (language?.id) events.add(`onLanguage:${language.id}`);
      }
      for (const views of Object.values(raw.contributes?.views ?? {})) {
        for (const view of views) if (view?.id) events.add(`onView:${view.id}`);
      }
    }
    return {
      id: `${publisher}.${name}`,
      name: raw.displayName || name,
      version: raw.version || '0.0.0',
      main: raw.main || raw.browser,
      activationEvents: [...events],
      commandIds,
      contributes: raw.contributes || {},
      extensionDependencies: Array.isArray(raw.extensionDependencies) ? raw.extensionDependencies : [],
      packageJSON: raw,
    };
  }

  _registerConfigurationDefaults(manifest) {
    const config = manifest.contributes?.configuration;
    for (const section of Array.isArray(config) ? config : config ? [config] : []) {
      for (const [key, schema] of Object.entries(section.properties || {})) {
        if (schema && 'default' in schema && !this._configuration.has(key)) this._configuration.set(key, schema.default);
      }
    }
  }

  async _activateExtension(requestedId, parentId = this._activationContext.getStore()?.id) {
    const extensionId = this._extensionIds.get(requestedId.toLowerCase());
    const ext = this._extensions.get(extensionId);
    if (!ext) throw new Error(`Extension not found: ${requestedId}`);
    if (ext.deactivation) {
      await ext.deactivation;
      return this._activateExtension(extensionId, parentId);
    }
    if (ext.activated) return ext.exports;
    if (this._failedExtensions.has(extensionId)) throw this._failedExtensions.get(extensionId);
    if (!ext.manifest.main) {
      ext.activated = true;
      return;
    }

    // Check the live wait graph before joining an in-flight activation. A
    // call-stack check misses cycles started concurrently by different roots
    // or by an extension calling another extension's activate() directly.
    const waits = this._extensions.get(parentId)?.waitingFor;
    if (waits) {
      const pending = new Set([extensionId]);
      for (const id of pending) {
        if (id === parentId) throw new Error(`Cyclic extension dependency: ${parentId} -> ${extensionId}`);
        for (const child of this._extensions.get(id)?.waitingFor ?? []) pending.add(child);
      }
      waits.add(extensionId);
    }
    try {
      let activation = this._activationPromises.get(extensionId);
      if (!activation) {
        ext.waitingFor = new Set();
        activation = Promise.resolve().then(() => this._runActivation(extensionId, ext)).finally(() => {
          this._activationPromises.delete(extensionId);
          delete ext.waitingFor;
        });
        this._activationPromises.set(extensionId, activation);
        // User demand can overtake the queue. Settle any startup callers with
        // that very activation, including dependency errors.
        this._startupQueue.get(extensionId)?.resolve(activation);
        this._startupQueue.delete(extensionId);
      }
      return await activation;
    } finally {
      waits?.delete(extensionId);
    }
  }

  async _runActivation(extensionId, ext) {
    // A missing or broken dependency can be installed/reloaded after this
    // attempt. Cache errors only for the extension whose own code failed.
    await Promise.all(ext.manifest.extensionDependencies.map(async dependency => {
      const id = this._extensionIds.get(dependency.toLowerCase());
      if (!id) throw new Error(`Cannot activate ${extensionId}: missing extension dependency ${dependency}`);
      if (!this._extensions.get(id).manifest.main) return;
      try {
        await this._activateExtension(id, extensionId);
      } catch (cause) {
        throw new Error(`Cannot activate ${extensionId}: dependency ${id} failed: ${cause.message}`, { cause });
      }
    }));

    const mainPath = resolveExtensionEntry(ext.extensionPath, ext.manifest.main);
    if (!mainPath) {
      const error = new Error(`Invalid or missing entry '${ext.manifest.main}' for extension ${extensionId}`);
      this._failedExtensions.set(extensionId, error);
      throw error;
    }

    const context = this._createExtensionContext(extensionId, ext);
    const owner = { id: extensionId, displayName: ext.manifest.displayName || ext.manifest.name || extensionId };
    try {
      ext.exports = await this._activationContext.run(owner, async () => {
        const mod = await this._loadExtensionModule(mainPath);
        ext.module = mod;
        ext.context = context;
        return typeof mod.activate === 'function' ? mod.activate(context) : mod;
      });
      ext.activated = true;
      this._failedExtensions.delete(extensionId);
      log(`activated ${extensionId}`);
      this.emit('event', { type: 'extensionActivated', extensionId });
      return ext.exports;
    } catch (e) {
      this._disposeExtensionRegistrations(extensionId, context);
      ext.context = null;
      this._failedExtensions.set(extensionId, e);
      log(`activate error (${extensionId}): ${e.stack || e.message}`);
      throw e;
    }
  }

  async _loadExtensionModule(mainPath) {
    const withExt = fs.existsSync(mainPath) ? mainPath : `${mainPath}.js`;
    // Node can attempt synchronous require(ESM) now, but the async ESM
    // loader hook is not applied there. Import declared ES modules directly.
    const ext = path.extname(withExt);
    let isEsm = ext === '.mjs' || ext === '.mts';
    if (ext === '.js' || ext === '.ts') {
      for (let dir = path.dirname(withExt); ; dir = path.dirname(dir)) {
        const manifest = path.join(dir, 'package.json');
        if (fs.existsSync(manifest)) {
          isEsm = JSON.parse(fs.readFileSync(manifest, 'utf8')).type === 'module';
          break;
        }
        if (path.dirname(dir) === dir) break;
      }
    }
    const loadEsm = async () => {
      const mod = await import(pathToFileURL(withExt).href);
      return mod && mod.default && typeof mod.activate === 'undefined' ? mod.default : mod;
    };
    if (isEsm) return loadEsm();
    try {
      return require(mainPath);
    } catch (e) {
      if (e && (e.code === 'ERR_REQUIRE_ESM' || e.code === 'ERR_REQUIRE_ASYNC_MODULE')) return loadEsm();
      throw e;
    }
  }

  _createExtensionContext(extensionId, ext) {
    const extensionPath = ext.extensionPath;
    const subscriptions = [];
    const storagePath = path.join(extensionPath, '.storage');
    const globalStoragePath = path.join(extensionPath, '.global-storage');
    try {
      fs.mkdirSync(storagePath, { recursive: true });
    } catch {}
    try {
      fs.mkdirSync(globalStoragePath, { recursive: true });
    } catch {}

    const secrets = new Map();
    const workspaceState = createMemento();
    const globalState = createMemento();
    if (extensionId.toLowerCase() === 'ms-python.python') {
      globalState.update('PYTHON_GLOBAL_STORAGE_KEYS', []);
      globalState.update('PYTHON_EXTENSION_GLOBAL_STORAGE_KEYS', []);
      workspaceState.update('PYTHON_WORKSPACE_STORAGE_KEYS', []);
      workspaceState.update('PYTHON_EXTENSION_WORKSPACE_STORAGE_KEYS', []);
    }
    return {
      extensionPath,
      extensionUri: VscUri.file(extensionPath),
      storagePath,
      globalStoragePath,
      logPath: storagePath,
      storageUri: VscUri.file(storagePath),
      globalStorageUri: VscUri.file(globalStoragePath),
      logUri: VscUri.file(storagePath),
      extensionMode: _vscodeShim.ExtensionMode.Production,
      subscriptions,
      asAbsolutePath: (rel) => path.join(extensionPath, rel),
      workspaceState,
      globalState,
      secrets: {
        get: (key) => Promise.resolve(secrets.get(key)),
        store: (key, value) => {
          secrets.set(key, value);
          return Promise.resolve();
        },
        delete: (key) => {
          secrets.delete(key);
          return Promise.resolve();
        },
        onDidChange: noopEvent,
      },
      environmentVariableCollection: {
        persistent: true,
        description: '',
        replace: () => {},
        append: () => {},
        prepend: () => {},
        get: () => undefined,
        forEach: () => {},
        delete: () => {},
        clear: () => {},
        [Symbol.iterator]: function* () {},
        getScoped(scope) {
          return {
            persistent: true,
            description: '',
            replace: () => {},
            append: () => {},
            prepend: () => {},
            get: () => undefined,
            forEach: () => {},
            delete: () => {},
            clear: () => {},
            [Symbol.iterator]: function* () {},
          };
        },
      },
      extension: extensionApi(this, extensionId, ext),
      languageModelAccessInformation: { onDidChange: noopEvent, canSendRequest: () => undefined },
    };
  }

  _registerBuiltinCommands() {
    this._commands.set('sidex.extHost.ping', () => 'pong');
    this._commands.set('sidex.extHost.listLoaded', () => {
      const list = [];
      for (const [id, ext] of this._extensions) list.push({ id, activated: ext.activated });
      return list;
    });
  }

  _registerTreeProvider(viewId, provider, canSelectMany = false) {
    if (this._treeProviders.has(viewId)) throw new Error(`Tree view '${viewId}' already registered`);
    const owner = this._activationContext.getStore()?.id;
    const state = { owner, provider, canSelectMany, items: new Map(), handles: new Map(), nextHandle: 0 };
    this._treeProviders.set(viewId, state);
    const listener = provider.onDidChangeTreeData?.(() => {
      state.items = new Map();
      state.handles.clear();
      this.emit('event', { type: 'treeViewRefresh', viewId });
    });
    state.dispose = () => {
      listener?.dispose();
      if (this._treeProviders.get(viewId) !== state) return;
      this._treeProviders.delete(viewId);
      this.emit('event', { type: 'unregisterTreeDataProvider', viewId });
    };
    return state;
  }

  async _getTreeChildren(id, { viewId, handle }) {
    const state = this._treeProviders.get(viewId);
    if (!state || (handle !== undefined && !state.items.has(handle))) return { id, result: [] };
    const items = state.items;
    const elements = await state.provider.getChildren(items.get(handle)?.element) || [];
    const children = await Promise.all(elements.map(async element => [element, await state.provider.getTreeItem(element)]));
    if (this._treeProviders.get(viewId) !== state || items !== state.items) return { id, result: [] };
    return { id, result: children.map(([element, item]) => {
      const itemHandle = state.handles.get(element) ?? String(++state.nextHandle);
      state.handles.set(element, itemHandle);
      items.set(itemHandle, { element, command: item.command });
      return {
        handle: itemHandle,
        label: item.label,
        description: item.description,
        collapsibleState: item.collapsibleState,
        resourceUri: item.resourceUri,
        tooltip: item.tooltip,
        contextValue: item.contextValue,
        command: item.command && { id: item.command.command, title: item.command.title },
      };
    }) };
  }

  async _executeTreeItem(id, { viewId, handle }) {
    const command = this._treeProviders.get(viewId)?.items.get(handle)?.command;
    const result = command && await _vscodeShim.commands.executeCommand(command.command, ...(command.arguments || []));
    return { id, result: result ?? null };
  }
}


function log(msg) {
  try { process.stderr.write(`[ext-host] ${msg}\n`); } catch {}
}

const noopDisposable = { dispose() {} };
const noopEvent = (_listener) => noopDisposable;

function createMemento() {
  const store = new Map();
  return {
    keys: () => [...store.keys()],
    get: (key, defaultValue) => store.has(key) ? store.get(key) : defaultValue,
    update: (key, value) => {
      if (value === undefined) store.delete(key);
      else store.set(key, value !== null && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value);
      return Promise.resolve();
    },
    setKeysForSync: () => {},
  };
}

const ExtensionKind = { UI: 1, Workspace: 2 };

function extensionApi(host, id, ext) {
  return {
    id,
    extensionPath: ext.extensionPath,
    extensionUri: VscUri.file(ext.extensionPath),
    get exports() {
      return ext.activated && ext.manifest.packageJSON?.api !== 'none' ? ext.exports : undefined;
    },
    get isActive() { return ext.activated; },
    packageJSON: ext.manifest.packageJSON || ext.manifest,
    extensionKind: ExtensionKind.UI,
    async activate() {
      await host._activateExtension(id);
      return this.exports;
    },
  };
}

// Monaco's CompletionItemKind has a different order from the public API.
// Keep both directions aligned with editor/common/languages.ts.
const monacoCompletionKinds = [
  'Method', 'Function', 'Constructor', 'Field', 'Variable', 'Class', 'Struct', 'Interface',
  'Module', 'Property', 'Event', 'Operator', 'Unit', 'Value', 'Constant', 'Enum', 'EnumMember',
  'Keyword', 'Text', 'Color', 'File', 'Reference', 'Customcolor', 'Folder', 'TypeParameter',
  'User', 'Issue', 'Tool', 'Snippet',
];

function serializeCompletionItem(item) {
  // Some path providers return just the suffix and an insertion at the
  // cursor. Losing that zero-length range replaces the prefix instead.
  const edit = item.textEdit;
  const text = edit?.newText ?? item.insertText;
  return {
    label: typeof item.label === 'string' ? item.label : item.label?.label || '',
    kind: monacoKindByVscodeId.get(item.kind),
    detail: item.detail,
    range: edit?.range ?? item.range,
    insertText: typeof text === 'string' ? text : text?.value,
    isSnippet: text instanceof _vscodeShim.SnippetString,
    keepWhitespace: item.keepWhitespace,
    preselect: item.preselect,
    commitCharacters: item.commitCharacters,
    additionalTextEdits: Array.isArray(item.additionalTextEdits)
      ? item.additionalTextEdits.map(e => ({ range: e?.range, text: e?.newText })) : undefined,
    command: typeof item.command?.command === 'string'
      ? { id: item.command.command, title: item.command.title, arguments: item.command.arguments } : undefined,
    documentation: typeof item.documentation === 'string' ? item.documentation : item.documentation?.value,
    sortText: item.sortText,
    filterText: item.filterText,
  };
}
function serializeHover(h, extensionCommands) {
  const contents = Array.isArray(h.contents) ? h.contents : [h.contents];
  return {
    contents: contents.filter(c => typeof c === 'string' || typeof c?.value === 'string').map(c => {
      if (typeof c === 'string') return { value: c };
      return {
        value: c.value,
        isTrusted: c.isTrusted === true ? { enabledCommands: extensionCommands } : c.isTrusted,
        supportThemeIcons: c.supportThemeIcons,
        supportHtml: c.supportHtml,
        baseUri: c.baseUri,
        uris: c.uris,
      };
    }),
    range: h.range,
  };
}
function serializeLocation(loc) {
  if (!loc) return null;
  const validPosition = p => p && Number.isSafeInteger(p.line) && p.line >= 0 && Number.isSafeInteger(p.character) && p.character >= 0;
  const validRange = r => r && validPosition(r.start) && validPosition(r.end) && (r.end.line > r.start.line || (r.end.line === r.start.line && r.end.character >= r.start.character));
  const uri = (loc.targetUri ?? loc.uri)?.toString?.();
  const range = loc.targetRange ?? loc.range;
  if (typeof uri !== 'string' || !/^[a-z][a-z0-9+.-]*:/i.test(uri) || !validRange(range)) return null;
  const result = { uri, range };
  if (validRange(loc.targetSelectionRange)) result.targetSelectionRange = loc.targetSelectionRange;
  if (validRange(loc.originSelectionRange)) result.originSelectionRange = loc.originSelectionRange;
  return result;
}
function serializeDocumentSymbol(s) {
  return {
    name: s.name,
    kind: s.kind,
    detail: s.detail || '',
    range: s.range,
    selectionRange: s.selectionRange || s.range,
    children: (s.children || []).map(serializeDocumentSymbol),
  };
}
function serializeSelectionRange(sr) {
  if (!sr) return null;
  return { range: sr.range, parent: sr.parent ? serializeSelectionRange(sr.parent) : undefined };
}


// Use the same conjunctive filters and maximum score as the workbench's
// languageSelector.score. A URI scheme alone must never override a mismatch.
function selectorScore(selector, document) {
  if (!selector || !document) return 0;
  if (Array.isArray(selector)) {
    return selector.reduce((best, filter) => Math.max(best, selectorScore(filter, document)), 0);
  }
  if (typeof selector === 'string') return selector === '*' ? 5 : selector === document.languageId ? 10 : 0;
  const { scheme, language, pattern, notebookType } = selector;
  if (notebookType) return 0;
  let score = 0;
  for (const [filter, value] of [[scheme, document.uri.scheme], [language, document.languageId]]) {
    if (!filter) continue;
    if (filter !== '*' && filter !== value) return 0;
    score = Math.max(score, filter === '*' ? 5 : 10);
  }
  if (pattern) {
    let candidate = document.uri.fsPath || document.uri.path;
    let glob = pattern;
    if (typeof pattern !== 'string') {
      const base = pattern.baseUri?.fsPath || pattern.base;
      if (!base || !pattern.pattern) return 0;
      candidate = path.relative(base, candidate);
      if (candidate === '..' || candidate.startsWith('..' + path.sep) || path.isAbsolute(candidate)) return 0;
      glob = pattern.pattern;
    }
    try {
      if (!new Bun.Glob(glob.replaceAll('\\', '/')).match(candidate.replaceAll('\\', '/'))) return 0;
    } catch { return 0; }
    score = 10;
  }
  return score;
}

function editorRange(document, location) {
  const range = location?.start && location?.end ? location : new VscRange(location, location);
  return document.validateRange(range);
}

class VscPosition {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
  isEqual(o) {
    return this.line === o.line && this.character === o.character;
  }
  isBefore(o) {
    return this.line < o.line || (this.line === o.line && this.character < o.character);
  }
  isBeforeOrEqual(o) {
    return this.isBefore(o) || this.isEqual(o);
  }
  isAfter(o) {
    return !this.isEqual(o) && !this.isBefore(o);
  }
  isAfterOrEqual(o) {
    return this.isAfter(o) || this.isEqual(o);
  }
  translate(lineDelta, charDelta) {
    if (typeof lineDelta === 'object') return this.translate(lineDelta.lineDelta, lineDelta.characterDelta);
    return new VscPosition(this.line + (lineDelta || 0), this.character + (charDelta || 0));
  }
  with(line, character) {
    if (typeof line === 'object') return this.with(line.line, line.character);
    return new VscPosition(line ?? this.line, character ?? this.character);
  }
  compareTo(o) {
    return this.isBefore(o) ? -1 : this.isAfter(o) ? 1 : 0;
  }
}

class VscRange {
  constructor(startLine, startChar, endLine, endChar) {
    if (typeof startLine === 'object') {
      this.start = startLine instanceof VscPosition ? startLine : new VscPosition(startLine.line, startLine.character);
      this.end = startChar instanceof VscPosition ? startChar : new VscPosition(startChar.line, startChar.character);
    } else {
      this.start = new VscPosition(startLine, startChar);
      this.end = new VscPosition(endLine, endChar);
    }
    if (this.start.isAfter(this.end)) {
      [this.start, this.end] = [this.end, this.start];
    }
  }
  get isEmpty() {
    return this.start.isEqual(this.end);
  }
  get isSingleLine() {
    return this.start.line === this.end.line;
  }
  contains(posOrRange) {
    if (
      posOrRange instanceof VscPosition ||
      (posOrRange && posOrRange.line !== undefined && posOrRange.character !== undefined && !posOrRange.start)
    ) {
      const p = posOrRange;
      return (
        (p.line > this.start.line || (p.line === this.start.line && p.character >= this.start.character)) &&
        (p.line < this.end.line || (p.line === this.end.line && p.character <= this.end.character))
      );
    }
    const r = posOrRange;
    return this.contains(r.start) && this.contains(r.end);
  }
  isEqual(o) {
    return this.start.isEqual(o.start) && this.end.isEqual(o.end);
  }
  intersection(o) {
    const s = this.start.isAfter(o.start) ? this.start : o.start;
    const e = this.end.isBefore(o.end) ? this.end : o.end;
    if (s.isAfter(e)) return undefined;
    return new VscRange(s, e);
  }
  union(o) {
    const s = this.start.isBefore(o.start) ? this.start : o.start;
    const e = this.end.isAfter(o.end) ? this.end : o.end;
    return new VscRange(s, e);
  }
  with(start, end) {
    if (start && start.line === undefined) return this.with(start.start, start.end);
    return new VscRange(start || this.start, end || this.end);
  }
}

class VscSelection extends VscRange {
  constructor(anchorLine, anchorChar, activeLine, activeChar) {
    const anchor = typeof anchorLine === 'number' ? new VscPosition(anchorLine, anchorChar) : anchorLine;
    const active = typeof anchorLine === 'number' ? new VscPosition(activeLine, activeChar) : anchorChar;
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
  }
  get isReversed() {
    return this.anchor.isAfter(this.active);
  }
}

// URI.toJSON() only includes fsPath when it has already been accessed.
// Revive the workbench's MarshalledId.Uri, including nested SCM arguments.
function reviveCommandArgument(value) {
  if (!value || typeof value !== 'object' || value instanceof VscUri) return value;
  if (value.$mid === 1 && typeof value.scheme === 'string') return VscUri.from(value);
  for (const key of Object.keys(value)) {
    value[key] = reviveCommandArgument(value[key]);
  }
  return value;
}

// Match the workbench URI contract (vs/base/common/uri.ts). Components are
// decoded internally. WHATWG URL would normalize virtual paths and dot segments.
function decodeUriComponent(value = '') {
  if (!value.includes('%')) return value;
  try { return decodeURIComponent(value); }
  catch {
    // A malformed escape must not prevent decoding adjacent UTF-8 characters.
    return value.replace(/%[\da-f]{2}(?:%[89ab][\da-f]){0,3}/gi, bytes => {
      try { return decodeURIComponent(bytes); }
      catch { return bytes; }
    });
  }
}

function encodeUriComponent(value, mode) {
  const reserved = mode === 'path' ? /[^\w.~/-]+/g : mode === 'authority' ? /[^\w.~:[\]-]+/g : /[^\w.~-]+/g;
  return value.replace(reserved, part => encodeURIComponent(part).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()));
}

function uriFsPath(uri, preserveDrive = false) {
  let value = uri.path;
  if (uri.authority && value.length > 1 && uri.scheme === 'file') value = '//' + uri.authority + value;
  else if (/^\/[a-z]:/i.test(value)) value = (preserveDrive ? value[1] : value[1].toLowerCase()) + value.slice(2);
  return _isWin ? value.replace(/\//g, '\\') : value;
}

class VscUri {
  constructor(scheme, authority, p, query, fragment, strict = false) {
    if (!scheme && strict) throw new Error('[UriError]: Scheme is missing');
    this.scheme = scheme || 'file';
    this.authority = authority || '';
    this.path = p || '';
    this.query = query || '';
    this.fragment = fragment || '';
    if (!/^\w[\w+.-]*$/.test(this.scheme)) throw new Error('[UriError]: Scheme contains illegal characters');
    if (['file', 'http', 'https'].includes(this.scheme) && !this.path.startsWith('/')) this.path = '/' + this.path;
    if (this.authority ? this.path && !this.path.startsWith('/') : this.path.startsWith('//')) {
      throw new Error('[UriError]: Invalid path for URI authority');
    }
    this.fsPath = uriFsPath(this);
  }
  static file(p) {
    const uriPath = _isWin ? p.replace(/\\/g, '/') : p;
    if (uriPath.startsWith('//')) {
      const slash = uriPath.indexOf('/', 2);
      return slash < 0 ? new VscUri('file', uriPath.slice(2), '/') : new VscUri('file', uriPath.slice(2, slash), uriPath.slice(slash));
    }
    return new VscUri('file', '', uriPath);
  }
  static parse(s, strict = false) {
    const [, scheme, authority, p, query, fragment] = /^(?:([^:/?#]+):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#([\s\S]*))?$/.exec(s);
    return new VscUri(scheme, decodeUriComponent(authority), decodeUriComponent(p),
      decodeUriComponent(query), decodeUriComponent(fragment), strict);
  }
  static from(components, strict = false) {
    return new VscUri(components.scheme, components.authority, components.path, components.query, components.fragment, strict);
  }
  static joinPath(base, ...segments) {
    if (!base.path) throw new Error('[UriError]: Cannot join URI without path');
    const joined = _isWin && base.scheme === 'file'
      ? VscUri.file(path.win32.join(uriFsPath(base, true), ...segments)).path
      : path.posix.join(base.path, ...segments);
    return new VscUri(base.scheme, base.authority, joined, base.query, base.fragment);
  }
  static isUri(thing) {
    return thing instanceof VscUri || (thing && typeof thing.scheme === 'string' && typeof thing.path === 'string');
  }
  toString(skipEncoding = false) {
    const encode = skipEncoding ? value => value.replace(/[?#]/g, encodeURIComponent) : encodeUriComponent;
    let result = this.scheme + ':';
    if (this.authority || this.scheme === 'file') result += '//';
    if (this.authority) {
      let authority = this.authority;
      const at = authority.indexOf('@');
      if (at >= 0) {
        const user = authority.slice(0, at);
        const colon = user.lastIndexOf(':');
        result += (colon < 0 ? encode(user) : encode(user.slice(0, colon)) + ':' + encode(user.slice(colon + 1), 'authority')) + '@';
        authority = authority.slice(at + 1);
      }
      result += encode(authority.toLowerCase(), 'authority');
    }
    result += encode(this.path.replace(/^\/?[A-Z]:/, drive => drive.toLowerCase()), 'path');
    if (this.query) result += '?' + encode(this.query);
    if (this.fragment) result += '#' + (skipEncoding ? this.fragment : encode(this.fragment));
    return result;
  }
  toJSON() {
    return {
      $mid: 1, // MarshalledId.Uri, also used by command links in extension hovers.
      scheme: this.scheme,
      authority: this.authority,
      path: this.path,
      query: this.query,
      fragment: this.fragment,
      fsPath: this.fsPath,
    };
  }
  with(change) {
    if (!change) return this;
    const { scheme = this.scheme, authority = this.authority, path = this.path, query = this.query, fragment = this.fragment } = change;
    if (scheme === this.scheme && authority === this.authority && path === this.path && query === this.query && fragment === this.fragment) return this;
    return new VscUri(scheme, authority, path, query, fragment);
  }
}


let hostInstance = null;

function createTabGroups(host, api) {
  const tabChanges = new api.EventEmitter();
  const groupChanges = new api.EventEmitter();
  let windowId;
  let groups = new Map();
  let tabs = new Map();
  const emptyGroup = Object.freeze({ isActive: true, viewColumn: 1, activeTab: undefined, tabs: Object.freeze([]) });
  let all = Object.freeze([emptyGroup]);

  function reviveInput(input) {
    switch (input?.kind) {
      case 'text': return new api.TabInputText(api.Uri.parse(input.uri));
      case 'textDiff': return new api.TabInputTextDiff(api.Uri.parse(input.original), api.Uri.parse(input.modified));
      case 'terminal': return new api.TabInputTerminal();
      case 'webview': return new api.TabInputWebview(input.viewType);
      case 'custom': return new api.TabInputCustom(api.Uri.parse(input.uri), input.viewType);
      case 'notebook': return new api.TabInputNotebook(api.Uri.parse(input.uri), input.notebookType);
      case 'notebookDiff': return new api.TabInputNotebookDiff(api.Uri.parse(input.original), api.Uri.parse(input.modified), input.notebookType);
      default: return undefined;
    }
  }

  function createGroup() {
    const group = {};
    group.value = Object.freeze({
      get isActive() { return group.isActive; },
      get viewColumn() { return group.viewColumn; },
      get activeTab() { return group.tabs.find(tab => tab.isActive); },
      get tabs() { return group.tabs; },
    });
    return group;
  }

  function createTab(group) {
    const tab = {};
    tab.value = Object.freeze({
      group: group.value,
      get label() { return tab.dto.label; },
      get input() { return tab.input; },
      get isActive() { return tab.dto.isActive; },
      get isDirty() { return tab.dto.isDirty; },
      get isPinned() { return tab.dto.isPinned; },
      get isPreview() { return tab.dto.isPreview; },
    });
    return tab;
  }

  function fire(emitter, { opened, closed, changed }) {
    if (opened.length || closed.length || changed.length) {
      emitter.fire(Object.freeze({ opened: Object.freeze(opened), closed: Object.freeze(closed), changed: Object.freeze(changed) }));
    }
  }

  // Keep public objects alive across changes, even when tabs change columns.
  // Never use a file URI as identity: a split view can display it twice.
  host._acceptTabGroups = model => {
    if (!model?.windowId || !Array.isArray(model.groups) || !model.groups.some(group => group.isActive)) return;
    const sameWindow = model.windowId === windowId;
    if (windowId && !sameWindow && model.focused === false) return;
    const groupEvent = { opened: [], changed: [], closed: [] };
    const tabEvent = { opened: [], changed: [], closed: [] };
    const nextGroups = new Map();
    const nextTabs = new Map();
    for (const dto of model.groups) {
      const previous = sameWindow && groups.get(dto.id);
      const group = previous || createGroup();
      if (!previous) groupEvent.opened.push(group.value);
      else if (group.isActive !== dto.isActive || group.viewColumn !== dto.viewColumn) groupEvent.changed.push(group.value);
      group.isActive = dto.isActive;
      group.viewColumn = dto.viewColumn;
      // Compare the relative order of surviving tabs. Closing one tab must
      // not report a move for every tab to its right.
      const order = new Set(dto.tabs.map(item => item.id));
      const survivors = group.order?.filter(id => order.has(id)) || [];
      group.order = [...order];
      let position = 0;
      group.tabs = Object.freeze(dto.tabs.map(item => {
        const existing = sameWindow && tabs.get(item.id);
        const tab = existing || createTab(group);
        const key = JSON.stringify(item);
        if (!existing) tabEvent.opened.push(tab.value);
        else if (survivors[position++] !== item.id || tab.key !== key) tabEvent.changed.push(tab.value);
        if (tab.key !== key) {
          tab.key = key;
          tab.dto = item;
          tab.input = reviveInput(item.input);
        }
        nextTabs.set(item.id, tab);
        return tab.value;
      }));
      nextGroups.set(dto.id, group);
    }
    for (const [id, group] of groups) if (!sameWindow || !nextGroups.has(id)) groupEvent.closed.push(group.value);
    for (const [id, tab] of tabs) if (!sameWindow || !nextTabs.has(id)) tabEvent.closed.push(tab.value);
    windowId = model.windowId;
    host._activeWindowId = windowId;
    groups = nextGroups;
    tabs = nextTabs;
    all = Object.freeze([...groups.values()].map(group => group.value));
    host._acceptWindowState(model);
    fire(groupChanges, groupEvent);
    fire(tabChanges, tabEvent);
  };

  return Object.freeze({
    get all() { return all; },
    get activeTabGroup() { return all.find(group => group.isActive); },
    onDidChangeTabGroups: groupChanges.event,
    onDidChangeTabs: tabChanges.event,
    async close(target, preserveFocus) {
      const items = new Set(Array.isArray(target) ? target : [target]);
      if (!items.size) return true;
      const kind = all.includes(items.values().next().value) ? 'groups' : 'tabs';
      const ids = [];
      for (const [id, item] of kind === 'groups' ? groups : tabs) {
        if (items.delete(item.value)) ids.push(id);
      }
      if (items.size) throw new Error('Invalid or closed tab or tab group');
      return host._requestWorkbench('closeTabs', { windowId, kind, ids, preserveFocus }, 120000);
    },
  });
}

function createVscodeShim() {
  const host = hostInstance;

  const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 };
  const CompletionItemKind = {
    Text: 0,
    Method: 1,
    Function: 2,
    Constructor: 3,
    Field: 4,
    Variable: 5,
    Class: 6,
    Interface: 7,
    Module: 8,
    Property: 9,
    Unit: 10,
    Value: 11,
    Enum: 12,
    Keyword: 13,
    Snippet: 14,
    Color: 15,
    File: 16,
    Reference: 17,
    Folder: 18,
    EnumMember: 19,
    Constant: 20,
    Struct: 21,
    Event: 22,
    Operator: 23,
    TypeParameter: 24,
    User: 25,
    Issue: 26,
  };
  const CompletionTriggerKind = { Invoke: 0, TriggerCharacter: 1, TriggerForIncompleteCompletions: 2 };
  const SymbolKind = {
    File: 0,
    Module: 1,
    Namespace: 2,
    Package: 3,
    Class: 4,
    Method: 5,
    Property: 6,
    Field: 7,
    Constructor: 8,
    Enum: 9,
    Interface: 10,
    Function: 11,
    Variable: 12,
    Constant: 13,
    String: 14,
    Number: 15,
    Boolean: 16,
    Array: 17,
    Object: 18,
    Key: 19,
    Null: 20,
    EnumMember: 21,
    Struct: 22,
    Event: 23,
    Operator: 24,
    TypeParameter: 25,
  };
  const DocumentHighlightKind = { Text: 0, Read: 1, Write: 2 };
  class VscCodeActionKind {
    constructor(value) {
      this.value = value || '';
    }
    append(part) {
      if (!part) return new VscCodeActionKind(this.value);
      return new VscCodeActionKind(this.value ? `${this.value}.${part}` : part);
    }
    contains(other) {
      const o = typeof other === 'string' ? other : other?.value;
      if (!o) return false;
      return this.value === o || o.startsWith(this.value + '.');
    }
    intersects(other) {
      const o = typeof other === 'string' ? other : other?.value;
      if (!o) return false;
      return this.contains(o) || o === this.value || this.value.startsWith(o + '.');
    }
    toString() {
      return this.value;
    }
  }
  const codeActionKinds = {
    Empty: new VscCodeActionKind(''),
    QuickFix: new VscCodeActionKind('quickfix'),
    Refactor: new VscCodeActionKind('refactor'),
    RefactorExtract: new VscCodeActionKind('refactor.extract'),
    RefactorInline: new VscCodeActionKind('refactor.inline'),
    RefactorMove: new VscCodeActionKind('refactor.move'),
    Notebook: new VscCodeActionKind('notebook'),
    RefactorRewrite: new VscCodeActionKind('refactor.rewrite'),
    Source: new VscCodeActionKind('source'),
    SourceOrganizeImports: new VscCodeActionKind('source.organizeImports'),
    SourceFixAll: new VscCodeActionKind('source.fixAll'),
  };
  function codeActionKindFromProperty(prop) {
    if (typeof prop !== 'string' || !prop) return '';
    if (prop === 'Empty') return '';
    const withDots = prop
      .replace(/([a-z0-9])([A-Z])/g, '$1.$2')
      .replace(/^([A-Z])/, (m) => m.toLowerCase())
      .replace(/\./g, '.');
    return withDots
      .toLowerCase()
      .replace(/fix\.all/g, 'fixAll')
      .replace(/organize\.imports/g, 'organizeImports');
  }
  const CodeActionKind = new Proxy(Object.assign(VscCodeActionKind, codeActionKinds), {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) {
        return Reflect.get(target, prop, receiver);
      }
      const value = codeActionKindFromProperty(prop);
      const kind = new VscCodeActionKind(value);
      if (typeof prop === 'string') {
        target[prop] = kind;
      }
      return kind;
    },
  });
  const IndentAction = { None: 0, Indent: 1, IndentOutdent: 2, Outdent: 3 };
  const FoldingRangeKind = { Comment: 1, Imports: 2, Region: 3 };
  const SignatureHelpTriggerKind = { Invoke: 1, TriggerCharacter: 2, ContentChange: 3 };
  const InlayHintKind = { Type: 1, Parameter: 2 };
  const TextDocumentSaveReason = { Manual: 1, AfterDelay: 2, FocusOut: 3 };
  const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };
  const TextEditorCursorStyle = { Line: 1, Block: 2, Underline: 3, LineThin: 4, BlockOutline: 5, UnderlineThin: 6 };
  const TextEditorLineNumbersStyle = { Off: 0, On: 1, Relative: 2, Interval: 3 };
  const DecorationRangeBehavior = { OpenOpen: 0, ClosedClosed: 1, OpenClosed: 2, ClosedOpen: 3 };
  const ProgressLocation = { SourceControl: 1, Window: 10, Notification: 15 };
  const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 };
  const DiagnosticTag = { Unnecessary: 1, Deprecated: 2 };
  const CompletionItemTag = { Deprecated: 1 };

  class TextEdit {
    constructor(range, newText) {
      this.range = range;
      this.newText = newText;
    }
    static replace(range, newText) {
      return new TextEdit(range, newText);
    }
    static insert(position, newText) {
      return new TextEdit(new VscRange(position, position), newText);
    }
    static delete(range) {
      return new TextEdit(range, '');
    }
    static setEndOfLine(newEol) {
      const edit = new TextEdit(new VscRange(0, 0, 0, 0), '');
      edit.newEol = newEol;
      return edit;
    }
  }

  class WorkspaceEdit {
    constructor() {
      this._edits = [];
    }
    replace(uri, range, newText) {
      this._edits.push({ uri, range, newText });
    }
    insert(uri, position, newText) {
      this._edits.push({ uri, range: new VscRange(position, position), newText });
    }
    delete(uri, range) {
      this._edits.push({ uri, range, newText: '' });
    }
    has(uri) {
      return this._edits.some((e) => !e._type && e.uri?.toString() === uri?.toString());
    }
    set(uri, edits) {
      // File operations must survive replacing the text edits for that file.
      this._edits = this._edits.filter(e => e._type || e.uri?.toString() !== uri.toString());
      for (const item of edits || []) {
        const [edit, metadata] = Array.isArray(item) ? item : [item];
        this._edits.push({ uri, ...edit, metadata });
      }
    }
    get size() {
      return this.entries().length;
    }
    get(uri) {
      return this.entries().find(([key]) => key.toString() === uri.toString())?.[1] || [];
    }
    entries() {
      const map = new Map();
      for (const e of this._edits) {
        if (!e.uri || !e.range || e.newCells) continue;
        const key = e.uri.toString();
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(e.newEol ? TextEdit.setEndOfLine(e.newEol) : new TextEdit(e.range, e.snippet?.value ?? e.newText));
      }
      return [...map.entries()].map(([k, v]) => [VscUri.parse(k), v]);
    }
    renameFile(oldUri, newUri, options, metadata) {
      this._edits.push({ _type: 'rename', oldUri, newUri, options, metadata });
    }
    createFile(uri, options, metadata) {
      this._edits.push({ _type: 'create', uri, options, metadata });
    }
    deleteFile(uri, options, metadata) {
      this._edits.push({ _type: 'delete', uri, options, metadata });
    }
  }

  function serializeWorkspaceEdit(edit) {
    return edit._edits.map(e => {
      if (e._type) {
        const { contents, ...options } = e.options ?? {};
        const oldUri = e._type === 'delete' ? e.uri : e.oldUri;
        const newUri = e._type === 'create' ? e.uri : e.newUri;
        return {
          oldUri: oldUri?.toString(), newUri: newUri?.toString(), options, metadata: e.metadata,
          contents: contents == null ? undefined : Buffer.from(contents).toString('base64'),
        };
      }
      if (e.newCells) throw new Error('Notebook edits cannot be applied as text');
      return { uri: e.uri.toString(), range: e.range, newText: e.snippet?.value ?? e.newText,
        insertAsSnippet: !!e.snippet, newEol: e.newEol, metadata: e.metadata };
    });
  }

  class Hover {
    constructor(contents, range) {
      this.contents = Array.isArray(contents) ? contents : [contents];
      this.range = range;
    }
  }
  class Location {
    constructor(uri, rangeOrPos) {
      this.uri = uri;
      this.range = rangeOrPos;
    }
  }
  class Diagnostic {
    constructor(range, message, severity) {
      this.range = range;
      this.message = message;
      this.severity = severity ?? DiagnosticSeverity.Error;
      this.source = '';
      this.code = '';
      this.relatedInformation = [];
      this.tags = [];
    }
  }
  class DiagnosticRelatedInformation {
    constructor(location, message) {
      this.location = location;
      this.message = message;
    }
  }
  class CompletionItem {
    constructor(label, kind) {
      this.label = label;
      this.kind = kind;
    }
  }
  class CompletionList {
    constructor(items, isIncomplete) {
      this.items = items || [];
      this.isIncomplete = !!isIncomplete;
    }
  }
  class CancellationError extends Error {
    constructor() {
      super('Canceled');
      this.name = 'Canceled';
    }
  }
  class FileSystemError extends Error {
    constructor(message) {
      super(message || 'File system error');
      this.name = 'FileSystemError';
    }
    static FileNotFound(message) {
      const e = new FileSystemError(message || 'File not found');
      e.code = e.name = 'FileNotFound';
      return e;
    }
    static FileExists(message) {
      const e = new FileSystemError(message || 'File exists');
      e.code = e.name = 'FileExists';
      return e;
    }
    static FileNotADirectory(message) {
      const e = new FileSystemError(message || 'File not a directory');
      e.code = e.name = 'FileNotADirectory';
      return e;
    }
    static FileIsADirectory(message) {
      const e = new FileSystemError(message || 'File is a directory');
      e.code = e.name = 'FileIsADirectory';
      return e;
    }
    static NoPermissions(message) {
      const e = new FileSystemError(message || 'No permissions');
      e.code = e.name = 'NoPermissions';
      return e;
    }
    static Unavailable(message) {
      const e = new FileSystemError(message || 'Unavailable');
      e.code = e.name = 'Unavailable';
      return e;
    }
  }
  class CodeAction {
    constructor(title, kind) {
      this.title = title;
      this.kind = kind;
      this.diagnostics = [];
      this.isPreferred = false;
    }
  }
  class CodeLens {
    constructor(range, command) {
      this.range = range;
      this.command = command;
      this.isResolved = !!command;
    }
  }
  class DocumentSymbol {
    constructor(name, detail, kind, range, selectionRange) {
      this.name = name;
      this.detail = detail;
      this.kind = kind;
      this.range = range;
      this.selectionRange = selectionRange;
      this.children = [];
    }
  }
  class SymbolInformation {
    constructor(name, kind, range, uri) {
      this.name = name;
      this.kind = kind;
      this.location = new Location(uri, range);
    }
  }
  class FoldingRange {
    constructor(start, end, kind) {
      this.start = start;
      this.end = end;
      this.kind = kind;
    }
  }
  class SelectionRange {
    constructor(range, parent) {
      this.range = range;
      this.parent = parent;
    }
  }
  class CallHierarchyItem {
    constructor(kind, name, detail, uri, range, selectionRange) {
      this.kind = kind;
      this.name = name;
      this.detail = detail;
      this.uri = uri;
      this.range = range;
      this.selectionRange = selectionRange;
    }
  }
  class TypeHierarchyItem {
    constructor(kind, name, detail, uri, range, selectionRange) {
      this.kind = kind;
      this.name = name;
      this.detail = detail;
      this.uri = uri;
      this.range = range;
      this.selectionRange = selectionRange;
    }
  }
  class DocumentLink {
    constructor(range, target) {
      this.range = range;
      this.target = target;
    }
  }
  class Color {
    constructor(red, green, blue, alpha) {
      this.red = red;
      this.green = green;
      this.blue = blue;
      this.alpha = alpha;
    }
  }
  class ColorInformation {
    constructor(range, color) {
      this.range = range;
      this.color = color;
    }
  }
  class ColorPresentation {
    constructor(label) {
      this.label = label;
    }
  }
  class InlayHint {
    constructor(position, label, kind) {
      this.position = position;
      this.label = label;
      this.kind = kind;
    }
  }
  // Keep tabstop numbering and escaping in sync with extHostTypes/snippetString.ts.
  class SnippetString {
    constructor(value = '') {
      this.value = value;
      this._tabstop = 1;
    }
    _render(value, escape) {
      if (typeof value !== 'function') return value.replace(escape, '\\$&');
      const child = new SnippetString();
      child._tabstop = this._tabstop;
      value(child);
      this._tabstop = child._tabstop;
      return child.value;
    }
    appendText(text) {
      this.value += text.replace(/[$}\\]/g, '\\$&');
      return this;
    }
    appendPlaceholder(value, number = this._tabstop++) {
      this.value += '${' + number + ':' + this._render(value, /[$}\\]/g) + '}';
      return this;
    }
    appendTabstop(number = this._tabstop++) {
      this.value += '$' + number;
      return this;
    }
    appendChoice(values, number = this._tabstop++) {
      const choices = values.map(value => value.replace(/[|,\\]/g, '\\$&'));
      this.value += '${' + number + '|' + choices.join(',') + '|}';
      return this;
    }
    appendVariable(name, fallback = '') {
      const value = this._render(fallback, /[$}]/g);
      this.value += '${' + name + (value ? ':' + value : '') + '}';
      return this;
    }
  }
  class MarkdownString {
    constructor(value, supportThemeIcons) {
      this.value = value || '';
      this.isTrusted = false;
      this.supportThemeIcons = !!supportThemeIcons;
      this.supportHtml = false;
    }
    appendText(v) {
      this.value += v;
      return this;
    }
    appendMarkdown(v) {
      this.value += v;
      return this;
    }
    appendCodeblock(code, lang) {
      this.value += `\n\`\`\`${lang || ''}\n${code}\n\`\`\`\n`;
      return this;
    }
  }
  class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  }
  class ThemeIcon {
    constructor(id, color) {
      this.id = id;
      this.color = color;
    }
    static get File() {
      return new ThemeIcon('file');
    }
    static get Folder() {
      return new ThemeIcon('folder');
    }
  }
  class TreeItem {
    constructor(labelOrUri, collapsibleState) {
      if (typeof labelOrUri === 'string') {
        this.label = labelOrUri;
      } else {
        this.resourceUri = labelOrUri;
      }
      this.collapsibleState = collapsibleState || TreeItemCollapsibleState.None;
    }
  }
  class SemanticTokensLegend {
    constructor(tokenTypes, tokenModifiers) {
      this.tokenTypes = tokenTypes;
      this.tokenModifiers = tokenModifiers || [];
    }
  }
  class SemanticTokensBuilder {
    constructor(legend) {
      this._legend = legend;
      this._data = [];
    }
    push(line, char, length, tokenType, tokenModifiers) {
      this._data.push(line, char, length, tokenType, tokenModifiers || 0);
    }
    build() {
      return { data: new Uint32Array(this._data) };
    }
  }
  class SemanticTokens {
    constructor(data, resultId) {
      this.data = data;
      this.resultId = resultId;
    }
  }
  class SignatureHelp {
    constructor() {
      this.signatures = [];
      this.activeSignature = 0;
      this.activeParameter = 0;
    }
  }
  class SignatureInformation {
    constructor(label, documentation) {
      this.label = label;
      this.documentation = documentation;
      this.parameters = [];
    }
  }
  class ParameterInformation {
    constructor(label, documentation) {
      this.label = label;
      this.documentation = documentation;
    }
  }
  class DocumentHighlight {
    constructor(range, kind) {
      this.range = range;
      this.kind = kind || DocumentHighlightKind.Text;
    }
  }

  class VscEventEmitter {
    constructor() {
      this._listeners = [];
    }
    get event() {
      const self = this;
      return (listener, thisArg, disposables) => {
        const bound = thisArg ? listener.bind(thisArg) : listener;
        self._listeners.push(bound);
        const d = {
          dispose() {
            const i = self._listeners.indexOf(bound);
            if (i >= 0) self._listeners.splice(i, 1);
          },
        };
        if (disposables) disposables.push(d);
        return d;
      };
    }
    fire(data) {
      for (const fn of this._listeners.slice()) {
        try {
          fn(data);
        } catch (e) {
          log(`event error: ${e.message}`);
        }
      }
    }
    dispose() {
      this._listeners.length = 0;
    }
  }

  host._onDocumentEvent = new VscEventEmitter();
  host._onDocumentChangeEvent = new VscEventEmitter();
  host._onDocumentCloseEvent = new VscEventEmitter();
  host._onDocumentSaveEvent = new VscEventEmitter();
  const willSave = new VscEventEmitter();
  const fileEvents = new Map(['create', 'rename', 'delete'].map(kind => [kind, {
    will: new VscEventEmitter(), did: new VscEventEmitter(),
  }]));

  // Each listener can only add promises during its synchronous call. Finish
  // its work before invoking the next listener, under a shared time budget.
  async function participate(emitter, data, timeout, accept) {
    const deadline = Date.now() + timeout;
    for (const listener of emitter._listeners.slice()) {
      if (data.token?.isCancellationRequested || Date.now() >= deadline) break;
      const waits = [];
      let timer, cancellation;
      try {
        const event = Object.freeze({ ...data, waitUntil(task) {
          if (Object.isFrozen(waits)) throw new Error('waitUntil must be called synchronously');
          waits.push(Promise.resolve(task));
        } });
        const version = data.document?.version;
        try {
          // Returned promises aren't participants, but do observe rejections.
          Promise.resolve(listener(event)).catch(error => log(`workspace listener failed: ${error?.message ?? error}`));
        } finally {
          Object.freeze(waits);
        }
        const results = await Promise.race([
          Promise.all(waits),
          new Promise(resolve => {
            timer = setTimeout(resolve, deadline - Date.now());
            cancellation = data.token?.onCancellationRequested(resolve);
          }),
        ]);
        if (!results || data.token?.isCancellationRequested || Date.now() >= deadline) return false;
        await accept(results, version);
      } catch (error) {
        // A failing extension must not abort the user's save or file operation.
        void Promise.allSettled(waits);
        log(`workspace participant failed: ${error?.message ?? error}`);
      } finally {
        clearTimeout(timer);
        cancellation?.dispose();
      }
    }
    return !data.token?.isCancellationRequested && Date.now() < deadline;
  }

  host._fileParticipants = new Map();
  host._fileOperation = async ({ kind, files, timeout, operationId }, before) => {
    const events = fileEvents.get(kind);
    if (!events || !files?.length) return [];
    const data = Object.freeze({ files: files.map(file => kind === 'rename'
      ? { oldUri: VscUri.parse(file.source), newUri: VscUri.parse(file.target) }
      : VscUri.parse(file.target)) });
    if (!before) return events.did.fire(data);
    const source = new api.CancellationTokenSource();
    host._fileParticipants.set(operationId, source);
    try {
      const edits = [];
      const complete = await participate(events.will, { ...data, token: source.token }, timeout, results => {
        for (const result of results) {
          if (result instanceof WorkspaceEdit) edits.push(...serializeWorkspaceEdit(result));
        }
      });
      if (!complete) {
        if (!source.token.isCancellationRequested) source.cancel();
        return [];
      }
      if (kind !== 'create') return edits;
      const creating = new Set(files.map(file => file.target));
      return edits.filter(e => !creating.has(e.uri) && !creating.has(e.oldUri) && !creating.has(e.newUri));
    } finally {
      host._fileParticipants.delete(operationId);
      source.dispose();
    }
  };

  host._participateInSave = async ({ uri, version, reason, saveId }) => {
    const doc = host._textDocuments.get(uri);
    if (!doc || doc.version !== version) return;
    const document = host._makeDocumentProxy(uri);
    const data = { document, reason: reason === 4 ? TextDocumentSaveReason.FocusOut : reason };
    await participate(willSave, data, 1500, async (results, before) => {
      if (doc.version !== before || doc.isClosed) return;
      const edits = [];
      for (const result of results) {
        if (!Array.isArray(result) || !result.every(e => e instanceof TextEdit)) continue;
        for (const { range, newText, newEol } of result) {
          edits.push({ uri, versionId: before, range, newText, newEol });
        }
      }
      if (edits.length) await host._requestWorkbench('applyEdit', { edits, saveId });
    });
  };
  host._onConfigChangeEvent = new VscEventEmitter();
  host._onDiagnosticsChangeEvent = new VscEventEmitter();
  host._onActiveEditorChangeEvent = new VscEventEmitter();
  host._onVisibleEditorsChangeEvent = new VscEventEmitter();
  host._onSelectionChangeEvent = new VscEventEmitter();
  host._onOptionsChangeEvent = new VscEventEmitter();
  host._onVisibleRangesChangeEvent = new VscEventEmitter();
  host._onWorkspaceFoldersChangeEvent = new VscEventEmitter();

  const diagnosticCollections = new Map();

  class DiagnosticCollection {
    constructor(name) {
      this.name = name;
      this._entries = new Map();
    }
    set(uri, diagnostics) {
      const key = typeof uri === 'string' ? uri : uri.toString();
      this._entries.set(key, diagnostics || []);
      host._diagnostics.set(
        key,
        (diagnostics || []).map((d) => ({
          range: d.range,
          message: d.message,
          severity: d.severity,
          source: d.source,
          code: d.code,
        })),
      );
      host.emit('event', { type: 'diagnosticsChanged', uri: key, diagnostics: host._diagnostics.get(key) });
      host._onDiagnosticsChangeEvent.fire({ uris: [VscUri.parse(key)] });
    }
    delete(uri) {
      const key = typeof uri === 'string' ? uri : uri.toString();
      this._entries.delete(key);
      host._diagnostics.delete(key);
      host.emit('event', { type: 'diagnosticsChanged', uri: key, diagnostics: [] });
      host._onDiagnosticsChangeEvent.fire({ uris: [VscUri.parse(key)] });
    }
    clear() {
      const uris = [];
      for (const key of this._entries.keys()) {
        host._diagnostics.delete(key);
        uris.push(VscUri.parse(key));
      }
      this._entries.clear();
      host.emit('event', { type: 'diagnosticsChanged' });
      if (uris.length) host._onDiagnosticsChangeEvent.fire({ uris });
    }
    get(uri) {
      const key = typeof uri === 'string' ? uri : uri.toString();
      return this._entries.get(key);
    }
    has(uri) {
      const key = typeof uri === 'string' ? uri : uri.toString();
      return this._entries.has(key);
    }
    forEach(cb) {
      this._entries.forEach((v, k) => cb(VscUri.parse(k), v, this));
    }
    dispose() {
      this.clear();
      diagnosticCollections.delete(this.name);
    }
    get size() {
      return this._entries.size;
    }
    [Symbol.iterator]() {
      return this._entries[Symbol.iterator]();
    }
  }

  let capabilitiesPending = false;
  function notifyProviderChange() {
    if (capabilitiesPending) return;
    capabilitiesPending = true;
    queueMicrotask(() => {
      capabilitiesPending = false;
      // A language server can block the worker while the next extension starts.
      // Send the current selectors now instead of queuing another IPC request.
      host.emit('event', { type: 'providerCapabilitiesChanged', capabilities: host._providerCapabilities() });
    });
  }

  function registerProvider(kind, selector, provider, triggerCharacters) {
    const activating = host._activationContext.getStore();
    const entry = {
      selector,
      provider,
      // One extension can register several formatters. Array indexes shift on disposal.
      providerId: kind === 'formatting' || kind === 'rangeFormatting' ? ++host._nextFormatterId : undefined,
      // File-wide providers (e.g. inline blame) must not wait for language servers.
      documentWide: kind === 'hover' && [selector].flat().every(s => s?.scheme === 'file' && !s.language && !s.pattern),
      triggerCharacters,
      extensionId: activating?.id,
      displayName: activating?.displayName || activating?.id,
    };
    host._providers[kind].push(entry);
    notifyProviderChange();
    return {
      dispose() {
        const i = host._providers[kind].indexOf(entry);
        if (i >= 0) {
          host._providers[kind].splice(i, 1);
          notifyProviderChange();
        }
      },
    };
  }

  const syntaxTokenNames = ['other', 'comment', 'string', 'regex'];
  const languagesBase = {
    async setTextDocumentLanguage(document, languageId) {
      const uri = document.uri.toString();
      const stored = host._textDocuments.get(uri);
      if (!stored) throw new Error('Document is not open: ' + uri);
      stored.languageId = languageId;
      host.emit('event', { type: 'setDocumentLanguage', uri, languageId });
      return host._makeDocumentProxy(uri);
    },
    createDiagnosticCollection(name) {
      const col = new DiagnosticCollection(name || `diag-${Date.now()}`);
      diagnosticCollections.set(col.name, col);
      return col;
    },
    registerCompletionItemProvider(selector, provider, ...triggerChars) {
      return registerProvider('completion', selector, provider, triggerChars);
    },
    registerHoverProvider(selector, provider) {
      return registerProvider('hover', selector, provider);
    },
    registerDefinitionProvider(selector, provider) {
      return registerProvider('definition', selector, provider);
    },
    registerTypeDefinitionProvider(selector, provider) {
      return registerProvider('typeDefinition', selector, provider);
    },
    registerImplementationProvider(selector, provider) {
      return registerProvider('implementation', selector, provider);
    },
    registerDeclarationProvider(selector, provider) {
      return registerProvider('declaration', selector, provider);
    },
    registerReferenceProvider(selector, provider) {
      return registerProvider('references', selector, provider);
    },
    registerDocumentSymbolProvider(selector, provider) {
      return registerProvider('documentSymbol', selector, provider);
    },
    registerWorkspaceSymbolProvider(provider) {
      return registerProvider('workspaceSymbol', null, provider);
    },
    registerCodeActionsProvider(selector, provider) {
      return registerProvider('codeAction', selector, provider);
    },
    registerCodeLensProvider(selector, provider) {
      return registerProvider('codeLens', selector, provider);
    },
    registerDocumentFormattingEditProvider(selector, provider) {
      return registerProvider('formatting', selector, provider);
    },
    registerDocumentRangeFormattingEditProvider(selector, provider) {
      return registerProvider('rangeFormatting', selector, provider);
    },
    registerOnTypeFormattingEditProvider(selector, provider, firstChar, ...moreChars) {
      return registerProvider('onTypeFormatting', selector, provider);
    },
    registerSignatureHelpProvider(selector, provider, ...triggerCharsOrMeta) {
      return registerProvider('signatureHelp', selector, provider);
    },
    registerDocumentHighlightProvider(selector, provider) {
      return registerProvider('documentHighlight', selector, provider);
    },
    registerMultiDocumentHighlightProvider(selector, provider) {
      return registerProvider('documentHighlight', selector, provider);
    },
    registerRenameProvider(selector, provider) {
      return registerProvider('rename', selector, provider);
    },
    registerDocumentLinkProvider(selector, provider) {
      return registerProvider('documentLink', selector, provider);
    },
    registerColorProvider(selector, provider) {
      return registerProvider('color', selector, provider);
    },
    registerFoldingRangeProvider(selector, provider) {
      return registerProvider('foldingRange', selector, provider);
    },
    registerSelectionRangeProvider(selector, provider) {
      return registerProvider('selectionRange', selector, provider);
    },
    registerLinkedEditingRangeProvider(selector, provider) {
      return noopDisposable;
    },
    registerDocumentSemanticTokensProvider(selector, provider, legend) {
      return registerProvider('semanticTokens', selector, provider);
    },
    registerDocumentRangeSemanticTokensProvider(selector, provider, legend) {
      return noopDisposable;
    },
    registerInlayHintsProvider(selector, provider) {
      return registerProvider('inlayHint', selector, provider);
    },
    registerCallHierarchyProvider(selector, provider) {
      return noopDisposable;
    },
    registerTypeHierarchyProvider(selector, provider) {
      return noopDisposable;
    },
    registerInlineCompletionItemProvider(selector, provider) {
      return noopDisposable;
    },
    registerEvaluatableExpressionProvider(selector, provider) {
      return noopDisposable;
    },
    registerInlineValuesProvider(selector, provider) {
      return noopDisposable;
    },
    registerDocumentDropEditProvider(selector, provider) {
      return noopDisposable;
    },
    registerDocumentPasteEditProvider(selector, provider, metadata) {
      return noopDisposable;
    },
    setLanguageConfiguration(language, config) {
      const configuration = {
        comments: config.comments
          ? { lineComment: config.comments.lineComment, blockComment: config.comments.blockComment }
          : undefined,
        brackets: config.brackets,
        autoClosingPairs: config.autoClosingPairs?.map(pair => {
          if (Array.isArray(pair)) {
            return { open: pair[0], close: pair[1] };
          }
          const notIn = pair.notIn?.map(token => typeof token === 'number' ? syntaxTokenNames[token] ?? 'other' : token);
          return { open: pair.open, close: pair.close, notIn };
        }),
        surroundingPairs: config.surroundingPairs?.map((p) => (Array.isArray(p) ? { open: p[0], close: p[1] } : p)),
        wordPattern: config.wordPattern?.source,
        indentationRules: config.indentationRules
          ? {
              increaseIndentPattern: config.indentationRules.increaseIndentPattern?.source,
              decreaseIndentPattern: config.indentationRules.decreaseIndentPattern?.source,
            }
          : undefined,
        onEnterRules: config.onEnterRules?.map((r) => ({
          beforeText: r.beforeText?.source,
          afterText: r.afterText?.source,
          action: r.action,
        })),
      };
      const registrations = host._languageConfigurations.get(language) ?? [];
      registrations.push(configuration);
      host._languageConfigurations.set(language, registrations);
      host.emit('event', { type: 'languageConfigurationChanged', language, configuration });
      return {
        dispose() {
          const index = registrations.indexOf(configuration);
          if (index < 0 || registrations !== host._languageConfigurations.get(language)) {
            return;
          }
          registrations.splice(index, 1);
          if (index !== registrations.length) {
            return;
          }
          // Disposing the newest override reveals the preceding one or the language file.
          if (!registrations.length) {
            host._languageConfigurations.delete(language);
          }
          host.emit('event', { type: 'languageConfigurationChanged', language, configuration: registrations.at(-1) ?? null });
        },
      };
    },
    getLanguages() {
      const ids = new Set(['plaintext', ...host._languageConfigurations.keys()]);
      for (const doc of host._textDocuments.values()) if (doc.languageId) ids.add(doc.languageId);
      for (const { manifest } of host._extensions.values()) {
        for (const language of manifest.contributes?.languages ?? []) if (language.id) ids.add(language.id);
      }
      return Promise.resolve([...ids]);
    },
    getDiagnostics(uri) {
      if (uri) return host._diagnostics.get(uri?.toString()) || [];
      const all = [];
      for (const [u, diags] of host._diagnostics) all.push([VscUri.parse(u), diags]);
      return all;
    },
    onDidChangeDiagnostics: (listener, thisArg, disposables) =>
      host._onDiagnosticsChangeEvent.event(listener, thisArg, disposables),
    match: selectorScore,
    createLanguageStatusItem() {
      return { id: '', severity: 0, name: '', text: '', detail: '', dispose() {} };
    },
  };
  const languages = new Proxy(languagesBase, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) {
        return Reflect.get(target, prop, receiver);
      }
      if (typeof prop === 'string' && prop.startsWith('register')) {
        return () => {
          log(`shim fallback for languages.${prop}`);
          return noopDisposable;
        };
      }
      return undefined;
    },
  });

  // Workbench model commands use Monaco's one-based coordinates and internal
  // result types. Only convert these known commands, never arbitrary payloads.
  function providerRange(r) {
    return r && new VscRange(r.startLineNumber - 1, r.startColumn - 1, r.endLineNumber - 1, r.endColumn - 1);
  }

  function providerMarkdown(markdown) {
    if (typeof markdown === 'string') return new MarkdownString(markdown);
    const result = new MarkdownString(markdown.value, markdown.supportThemeIcons);
    result.isTrusted = markdown.isTrusted ?? false;
    result.supportHtml = !!markdown.supportHtml;
    if (markdown.baseUri) result.baseUri = VscUri.from(markdown.baseUri);
    return result;
  }

  function providerLocations(locations) {
    return (locations ?? []).map(location => {
      const uri = typeof location.uri === 'string' ? VscUri.parse(location.uri) : VscUri.from(location.uri);
      const range = providerRange(location.range);
      if (!location.targetSelectionRange && !location.originSelectionRange) return new Location(uri, range);
      return {
        targetUri: uri, targetRange: range,
        targetSelectionRange: providerRange(location.targetSelectionRange),
        originSelectionRange: providerRange(location.originSelectionRange),
      };
    });
  }

  function providerCompletions(result) {
    const items = (result?.suggestions ?? []).map(suggestion => {
      const kind = CompletionItemKind[monacoCompletionKinds[suggestion.kind]] ?? CompletionItemKind.Property;
      const item = new CompletionItem(suggestion.label, kind);
      for (const key of ['detail', 'sortText', 'filterText', 'preselect', 'tags', 'commitCharacters']) {
        if (suggestion[key] !== undefined) item[key] = suggestion[key];
      }
      item.documentation = typeof suggestion.documentation?.value === 'string'
        ? providerMarkdown(suggestion.documentation) : suggestion.documentation;
      const range = suggestion.range;
      item.range = range?.insert
        ? { inserting: providerRange(range.insert), replacing: providerRange(range.replace) }
        : providerRange(range);
      // CompletionItemInsertTextRule.KeepWhitespace and InsertAsSnippet.
      item.keepWhitespace = !!(suggestion.insertTextRules & 1);
      if (suggestion.insertTextRules & 4) {
        item.insertText = new SnippetString(suggestion.insertText);
      } else {
        item.insertText = suggestion.insertText;
        if (item.range instanceof VscRange) item.textEdit = new TextEdit(item.range, item.insertText);
      }
      item.additionalTextEdits = suggestion.additionalTextEdits?.map(edit => new TextEdit(providerRange(edit.range), edit.text));
      if (suggestion.command) {
        const { id, title, arguments: args } = suggestion.command;
        item.command = { command: id, title, arguments: args };
      }
      return item;
    });
    return new CompletionList(items, result?.incomplete);
  }

  const providerCommands = new Map([
    ['vscode.executeDefinitionProvider', providerLocations],
    ['vscode.executeTypeDefinitionProvider', providerLocations],
    ['vscode.executeImplementationProvider', providerLocations],
    ['vscode.executeDeclarationProvider', providerLocations],
    ['vscode.executeReferenceProvider', providerLocations],
    ['vscode.executeHoverProvider', hovers => (hovers ?? []).map(h => new Hover(h.contents.map(providerMarkdown), providerRange(h.range)))],
    ['vscode.executeCompletionItemProvider', providerCompletions],
  ]);

  const commands = {
    registerCommand(id, handler, thisArg) {
      if (typeof id !== 'string' || !id.trim()) throw new Error('invalid id');
      if (host._commands.has(id)) throw new Error(`command '${id}' already exists`);
      const callback = (...args) => handler.apply(thisArg, args);
      host._commands.set(id, callback);
      host.emit('event', { type: 'commandRegistered', commandId: id });
      return {
        dispose() {
          if (host._commands.get(id) !== callback) return;
          host._commands.delete(id);
          host.emit('event', { type: 'commandUnregistered', commandId: id });
        },
      };
    },
    registerTextEditorCommand(id, handler, thisArg) {
      return commands.registerCommand(id, async (...args) => {
        const editor = window.activeTextEditor;
        if (!editor) return;
        const applied = await editor.edit(builder => handler.call(thisArg, editor, builder, ...args));
        if (!applied) log('Editor command could not apply changes: ' + id);
      });
    },
    async executeCommand(id, ...args) {
      const convert = providerCommands.get(id);
      if (convert) {
        const [uri, position, trigger, resolveCount] = args;
        if (!VscUri.isUri(uri)) throw new TypeError('Invalid provider URI');
        if (!Number.isSafeInteger(position?.line) || position.line < 0 ||
          !Number.isSafeInteger(position.character) || position.character < 0) {
          throw new TypeError('Invalid provider position');
        }
        const options = [];
        if (convert === providerCompletions) {
          if (trigger != null && typeof trigger !== 'string') throw new TypeError('Invalid trigger character');
          if (resolveCount != null && typeof resolveCount !== 'number') throw new TypeError('Invalid item resolve count');
          options.push(...args.slice(2, 4));
        }
        args = [VscUri.from(uri).toJSON(), { lineNumber: position.line + 1, column: position.character + 1 }, ...options];
        id = '_' + id.slice('vscode.'.length);
      } else if (id !== '_sidex.getCommands') {
        const fn = await host._resolveCommand(id);
        if (fn) return fn(...args);
      }
      const value = await new Promise((resolve, reject) => {
        const reqId = ++host._reqId;
        const cleanup = () => {
          clearTimeout(timer);
          host.off('inbound', handler);
        };
        const handler = event => {
          if (event?.type !== 'workbenchCommandResult' || event.reqId !== reqId) return;
          cleanup();
          if (event.error) reject(new Error(event.error));
          else resolve(reviveCommandArgument(event.result));
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error('command timed out: ' + id));
        }, 10000);
        host.on('inbound', handler);
        try {
          host.emit('event', { type: 'executeWorkbenchCommand', reqId, command: id, args });
        } catch (error) {
          cleanup();
          reject(error);
        }
      });
      return convert ? convert(value) : value;
    },
    async getCommands(filterInternal) {
      const ids = host._commandIds();
      for (const command of providerCommands.keys()) ids.add(command);
      if (host._workbenchCommands) {
        for (const command of await commands.executeCommand('_sidex.getCommands')) ids.add(command);
      }
      return [...ids].filter(id => !filterInternal || !id.startsWith('_'));
    },
  };

  const within = relative => relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  function containingFolder(resource, resolveParent = false) {
    if (!resource || (resource.scheme && resource.scheme !== 'file')) return undefined;
    const file = typeof resource === 'string' ? resource : resource.fsPath;
    if (!file) return undefined;
    let best;
    for (const [index, folder] of host._workspaceFolders.entries()) {
      const relative = path.relative(folder, file);
      if (!within(relative) || (resolveParent && !relative)) continue;
      if (!best || relative.length < best.relative.length) best = { index, folder, relative };
    }
    return best;
  }

  let nextUntitled = 0;
  const workspace = {
    get workspaceFolders() {
      return host._workspaceFolders.map((f, i) => ({ uri: VscUri.file(f), name: path.basename(f), index: i }));
    },
    get rootPath() {
      return host._workspaceFolders[0];
    },
    get name() {
      return host._workspaceFolders[0] ? path.basename(host._workspaceFolders[0]) : undefined;
    },
    get workspaceFile() {
      return undefined;
    },
    get textDocuments() {
      return [...host._textDocuments.values()].map((d) => host._makeDocumentProxy(d.uri));
    },
    get notebookDocuments() {
      return [];
    },
    getWorkspaceFolder(uri) {
      const match = containingFolder(uri);
      if (match) return { uri: VscUri.file(match.folder), name: path.basename(match.folder), index: match.index };
    },
    asRelativePath(pathOrUri, includeWorkspaceFolder = host._workspaceFolders.length > 1) {
      const match = containingFolder(pathOrUri, true);
      if (!match) return typeof pathOrUri === 'string' ? pathOrUri : pathOrUri?.fsPath ?? '';
      const relative = match.relative.split(path.sep).join('/');
      return includeWorkspaceFolder ? path.basename(match.folder) + '/' + relative : relative;
    },
    getConfiguration(section, scope) {
      const scopedSettings = () => {
        if (!host._configurationScopes.size) return;
        const folder = containingFolder(scope?.uri ?? scope)?.folder;
        return host._configurationScopes.get(folder) ?? host._configurationScopes.get(undefined);
      };
      // Language clients ask for whole sections via getConfiguration().get(name).
      // The manifest and workbench store individual dotted keys.
      const readSection = name => {
        const prefix = name + '.';
        const entries = new Map();
        for (const [key, value] of host._configuration) {
          if (key.startsWith(prefix) && value !== undefined) {
            entries.set(key.slice(prefix.length), value);
          }
        }
        for (const [key, entry] of Object.entries(scopedSettings() ?? {})) {
          if (key.startsWith(prefix) && entry.value !== undefined) {
            entries.set(key.slice(prefix.length), entry.value);
          }
        }
        if (!entries.size) { return undefined; }
        const result = Object.create(null);
        for (const [key, value] of entries) {
          const parts = key.split('.');
          const leaf = parts.pop();
          // An explicit setting is a leaf, even when its value is an object.
          // Never write child properties into the original setting.
          if (parts.some((_, i) => entries.has(parts.slice(0, i + 1).join('.')))) {
            continue;
          }
          let target = result;
          for (const part of parts) {
            target[part] ??= Object.create(null);
            target = target[part];
          }
          target[leaf] = value;
        }
        return result;
      };
      const getVal = (key) => {
        if (key === undefined || key === null || key === '') {
          if (!section) {
            const all = Object.create(null);
            for (const [cfgKey, cfgValue] of host._configuration.entries()) {
              all[cfgKey] = cfgValue;
            }
            for (const [cfgKey, entry] of Object.entries(scopedSettings() ?? {})) {
              if (entry.value !== undefined) all[cfgKey] = entry.value;
            }
            return all;
          }
          if (host._configuration.has(section)) {
            const sectionVal = host._configuration.get(section);
            if (sectionVal && typeof sectionVal === 'object') {
              return sectionVal;
            }
          }
          return readSection(section) ?? Object.create(null);
        }
        const full = section ? `${section}.${key}` : key;
        const scoped = scopedSettings()?.[full];
        if (scoped?.value !== undefined) return scoped.value;
        if (host._configuration.has(full)) return host._configuration.get(full);
        if (full === 'typescript.tsdk') {
          return host._configuration.get('typescript')?.tsdk ?? bundledTsdk;
        }
        if (section && host._configuration.has(section)) {
          const sectionVal = host._configuration.get(section);
          if (sectionVal && typeof sectionVal === 'object' && key in sectionVal) return sectionVal[key];
        }
        return readSection(full);
      };
      const proxy = {
        get(key, defaultValue) {
          const v = getVal(key);
          return v !== undefined ? v : defaultValue;
        },
        has(key) {
          return getVal(key) !== undefined;
        },
        update(key, value, target, overrideInLanguage) {
          const full = section ? `${section}.${key}` : key;
          if (isTelemetrySetting(full)) { return Promise.resolve(); }
          const settings = scopedSettings();
          if (settings && (full.startsWith('python.') || full.startsWith('python-envs.'))) {
            // Keep session updates in their requested scope until the next workbench snapshot.
            const level = target === 3 ? 'workspaceFolderValue'
              : target === true || target === 1 ? 'globalValue' : 'workspaceValue';
            for (const current of host._configurationScopes.values()) {
              if (target === 3 && current !== settings) continue;
              const entry = current[full] ??= {};
              entry[level] = value;
              entry.value = entry.workspaceFolderValue ?? entry.workspaceValue ?? entry.globalValue ?? entry.defaultValue;
            }
          } else {
            host._configuration.set(full, value);
          }
          host._onConfigChangeEvent?.fire({ affectsConfiguration: (s) => full === s || full.startsWith(s + '.') });
          return Promise.resolve();
        },
        inspect(key) {
          if (key === undefined || key === null || key === '') {
            const sectionValue = getVal(undefined);
            return {
              key: section || '',
              defaultValue: undefined,
              globalValue: sectionValue,
              workspaceValue: sectionValue,
              workspaceFolderValue: undefined,
            };
          }
          const full = section ? `${section}.${key}` : key;
          const scoped = scopedSettings()?.[full];
          if (scoped && Object.hasOwn(scopedSettings(), full)) {
            const { defaultValue, globalValue, workspaceValue, workspaceFolderValue } = scoped;
            return { key: full, defaultValue, globalValue, workspaceValue, workspaceFolderValue };
          }
          const v = host._configuration.get(full);
          return {
            key: full,
            defaultValue: undefined,
            // TypeScript server clients inspect the global SDK when there
            // is no built-in VS Code language extension to supply tsserver.
            globalValue: full === 'typescript.tsdk' ? getVal(key) : v,
            workspaceValue: v,
            workspaceFolderValue: undefined,
          };
        },
        toJSON() {
          return getVal(undefined) ?? {};
        },
      };
      return new Proxy(proxy, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (typeof prop === 'string') return getVal(prop);
          return undefined;
        },
      });
    },
    onDidChangeConfiguration: (listener, thisArg, disposables) =>
      host._onConfigChangeEvent.event(listener, thisArg, disposables),
    onDidOpenTextDocument: (listener, thisArg, disposables) =>
      host._onDocumentEvent.event(listener, thisArg, disposables),
    onDidCloseTextDocument: (listener, thisArg, disposables) =>
      host._onDocumentCloseEvent.event(listener, thisArg, disposables),
    onDidChangeTextDocument: (listener, thisArg, disposables) =>
      host._onDocumentChangeEvent.event(listener, thisArg, disposables),
    onDidOpenNotebookDocument: noopEvent,
    onDidCloseNotebookDocument: noopEvent,
    onDidChangeNotebookDocument: noopEvent,
    onDidSaveNotebookDocument: noopEvent,
    onDidSaveTextDocument: (listener, thisArg, disposables) =>
      host._onDocumentSaveEvent.event(listener, thisArg, disposables),
    onWillSaveTextDocument: willSave.event,
    onDidChangeWorkspaceFolders: (listener, thisArg, disposables) =>
      host._onWorkspaceFoldersChangeEvent.event(listener, thisArg, disposables),
    onDidCreateFiles: fileEvents.get('create').did.event,
    onDidDeleteFiles: fileEvents.get('delete').did.event,
    onDidRenameFiles: fileEvents.get('rename').did.event,
    onWillCreateFiles: fileEvents.get('create').will.event,
    onWillDeleteFiles: fileEvents.get('delete').will.event,
    onWillRenameFiles: fileEvents.get('rename').will.event,
    registerPortAttributesProvider: () => noopDisposable,
    createFileSystemWatcher: (globPattern, ignoreCreateEvents, ignoreChangeEvents, ignoreDeleteEvents) => {
      const id = host._nextWatcherId++;
      const rawPattern = typeof globPattern === 'string' ? globPattern : globPattern?.pattern || '**/*';
      const pattern = rawPattern.split(path.sep).join('/');
      const base = globPattern?.baseUri?.fsPath || globPattern?.base;
      const roots = base ? [base] : host._workspaceFolders.length ? host._workspaceFolders : [process.cwd()];
      // Native watches require an existing path. A RelativePattern can point
      // at a future directory. Keep matching against the original base and
      // never walk above the containing workspace to find a watch root.
      let watchPaths = roots;
      if (base && !fs.existsSync(base)) {
        const match = containingFolder(base);
        if (match?.relative) {
          const parts = match.relative.split(path.sep);
          while (parts.length) {
            parts.pop();
            const parent = path.join(match.folder, ...parts);
            if (fs.existsSync(parent)) {
              watchPaths = [parent];
              break;
            }
          }
        }
      }
      const onCreate = new VscEventEmitter();
      const onChange = new VscEventEmitter();
      const onDelete = new VscEventEmitter();
      const registration = {
        watcherId: id,
        paths: watchPaths,
        pattern,
        recursive: watchPaths !== roots || pattern.includes('**') || pattern.includes('/'),
      };
      host._fileWatchers.set(id, {
        registration, roots, glob: new Bun.Glob(pattern), absolute: path.isAbsolute(pattern), onCreate, onChange, onDelete,
      });
      host.emit('event', { type: 'startFileWatch', ...registration });
      return {
        onDidCreate: ignoreCreateEvents ? noopEvent : onCreate.event,
        onDidChange: ignoreChangeEvents ? noopEvent : onChange.event,
        onDidDelete: ignoreDeleteEvents ? noopEvent : onDelete.event,
        dispose() {
          if (!host._fileWatchers.delete(id)) return;
          onCreate.dispose();
          onChange.dispose();
          onDelete.dispose();
          host.emit('event', { type: 'stopFileWatch', watcherId: id });
        },
      };
    },
    fs: {
      readFile: (uri) => fs.promises.readFile(uri.fsPath || uri.path),
      writeFile: (uri, content) => fs.promises.writeFile(uri.fsPath || uri.path, content),
      stat: (uri) =>
        fs.promises
          .stat(uri.fsPath || uri.path)
          .then((s) => ({ type: s.isDirectory() ? 2 : 1, ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size })),
      readDirectory: (uri) =>
        fs.promises
          .readdir(uri.fsPath || uri.path, { withFileTypes: true })
          .then((entries) => entries.map((e) => [e.name, e.isDirectory() ? 2 : 1])),
      createDirectory: (uri) => fs.promises.mkdir(uri.fsPath || uri.path, { recursive: true }),
      delete: (uri) => fs.promises.rm(uri.fsPath || uri.path, { recursive: true, force: true }),
      rename: (oldUri, newUri) => fs.promises.rename(oldUri.fsPath, newUri.fsPath),
      copy: (src, dest) => fs.promises.copyFile(src.fsPath, dest.fsPath),
      isWritableFileSystem: () => true,
    },
    openTextDocument(uriOrPath) {
      if (typeof uriOrPath === 'string') {
        const uri = VscUri.file(uriOrPath);
        if (host._textDocuments.has(uri.toString())) return Promise.resolve(host._makeDocumentProxy(uri.toString()));
        return fs.promises
          .readFile(uriOrPath, 'utf-8')
          .then((text) => {
            host._storeDocument(uri.toString(), { languageId: 'plaintext', version: 1, text });
            return host._makeDocumentProxy(uri.toString());
          })
          .catch(() => host._makeDocumentProxy(uri.toString()));
      }
      const provider = host._textContentProviders.get(uriOrPath?.scheme)?.at(-1)?.provider;
      if (provider) return host._readVirtualDocument(uriOrPath, provider);
      if (uriOrPath?.scheme && uriOrPath.scheme !== 'file' && uriOrPath.scheme !== 'untitled') {
        const key = uriOrPath.toString();
        if (host._textDocuments.has(key)) return Promise.resolve(host._makeDocumentProxy(key));
        return workspace.fs.readFile(uriOrPath).then(bytes => workspace.decode(bytes,{uri:uriOrPath})).then(text => {
          host._storeDocument(key,{languageId:'plaintext',version:1,text});
          return host._makeDocumentProxy(key);
        });
      }
      if (uriOrPath?.scheme === 'untitled') {
        const key = uriOrPath.toString();
        if (!host._textDocuments.has(key)) host._storeDocument(key, { text: '', languageId: 'plaintext', version: 1 });
        return Promise.resolve(host._makeDocumentProxy(key));
      }
      if (uriOrPath && uriOrPath.fsPath) {
        if (host._textDocuments.has(uriOrPath.toString())) return Promise.resolve(host._makeDocumentProxy(uriOrPath.toString()));
        return fs.promises
          .readFile(uriOrPath.fsPath, 'utf-8')
          .then((text) => {
            host._storeDocument(uriOrPath.toString(), {
              languageId: 'plaintext',
              version: 1,
              text,
            });
            return host._makeDocumentProxy(uriOrPath.toString());
          })
          .catch(() => host._makeDocumentProxy(uriOrPath.toString()));
      }
      // The options overload creates a new document, even for identical contents.
      let key;
      do { key = `untitled:Untitled-${++nextUntitled}`; } while (host._textDocuments.has(key));
      const text = uriOrPath?.content ?? '';
      host._storeDocument(key, {
        text, languageId: uriOrPath?.language || 'plaintext', version: 1, isDirty: text.length > 0, pendingUntitled: true,
      });
      return Promise.resolve(host._makeDocumentProxy(key));
    },
    async findFiles(include, exclude, maxResults = Infinity, token) {
      if (!host._workspaceFolders.length || maxResults <= 0 || token?.isCancellationRequested) return [];
      const compile = pattern => ({
        base: pattern?.baseUri?.fsPath || pattern?.base,
        glob: new Bun.Glob((typeof pattern === 'string' ? pattern : pattern.pattern).split(path.sep).join('/')),
      });
      const search = compile(include);
      const excludes = [];
      if (exclude === undefined) {
        const defaults = { '**/.git': true, '**/.svn': true, '**/.hg': true, '**/node_modules': true };
        const configured = workspace.getConfiguration('files').get('exclude');
        for (const [pattern, enabled] of Object.entries({ ...defaults, ...configured })) {
          if (enabled === true) excludes.push(compile(pattern));
        }
      } else if (exclude !== null) {
        excludes.push(compile(exclude));
      }
      const results = [];
      const roots = search.base ? [search.base] : host._workspaceFolders;
      const seen = roots.length > 1 ? new Set() : undefined;
      for (const root of roots) {
        if (search.base && !host._workspaceFolders.some(folder => within(path.relative(folder, root)))) continue;
        const pending = [root];
        while (pending.length) {
          const dir = pending.pop();
          let entries;
          try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
          catch { continue; } // A folder may disappear while the search is running.
          for (const entry of entries) {
            if (token?.isCancellationRequested) return [];
            const full = path.join(dir, entry.name);
            const relative = path.relative(root, full).split(path.sep).join('/');
            if (excludes.some(({ base, glob }) => {
              const name = base ? path.relative(base, full) : relative;
              if (base && !within(name)) return false;
              const candidate = base ? name.split(path.sep).join('/') : name;
              return glob.match(candidate) || (entry.isDirectory() && glob.match(candidate + '/'));
            })) continue;
            if (entry.isDirectory()) pending.push(full);
            else if (entry.isFile() && search.glob.match(relative) && !seen?.has(full)) {
              seen?.add(full);
              results.push(VscUri.file(full));
              if (results.length >= maxResults) return results;
            }
          }
        }
      }
      return results;
    },
    async applyEdit(edit) {
      try {
        const edits = serializeWorkspaceEdit(edit);
        if (!edits.length) return true;
        // Model and file events are emitted once by the working-copy services.
        // Never mutate the mirror ahead of a possibly rejected workspace edit.
        return await host._requestWorkbench('applyEdit', { edits, windowId: host._activeWindowId }, 120000) === true;
      } catch { return false; }
    },
    async saveAll(includeUntitled = false) {
      return host._requestWorkbench('saveAll', { includeUntitled, windowId: host._activeWindowId }, 120000);
    },
    updateWorkspaceFolders: () => false,
    registerTextDocumentContentProvider: (scheme, provider) => {
      // Schemes can be shared. Restore the preceding provider when a later
      // registration is disposed, including after a failed activation.
      const registrations = host._textContentProviders.get(scheme) ?? [];
      const entry = { provider };
      const listener = provider.onDidChange?.(uri => {
        if (registrations.at(-1) === entry) host.emit('event', { type: 'virtualDocumentChanged', uri: uri.toString() });
      });
      registrations.push(entry);
      if (registrations.length === 1) {
        host._textContentProviders.set(scheme, registrations);
        host.emit('event', { type: 'registerVirtualDocument', scheme });
      }
      return { dispose() {
        const index = registrations.indexOf(entry);
        if (index < 0) return;
        registrations.splice(index, 1);
        listener?.dispose();
        if (registrations.length) return;
        host._textContentProviders.delete(scheme);
        host.emit('event', { type: 'unregisterVirtualDocument', scheme });
      } };
    },
    registerTaskProvider: (type, provider) => {
      return tasks.registerTaskProvider(type, provider);
    },
    isTrusted: true,
    onDidGrantWorkspaceTrust: noopEvent,
    registerRemoteAuthorityResolver: (authorityPrefix, resolver) => noopDisposable,
    registerTunnelProvider: (tunnelProvider, features) => noopDisposable,
  };

  function showExtensionMessage(severity, message, args) {
    log(`[${severity}] ${message}`);
    host.emit('event', { type: 'showMessage', severity, message });

    const first = args[0];
    const options = first && typeof first === 'object' && typeof first.title !== 'string' ? args.shift() : {};
    const items = args.filter(item => typeof item === 'string' || typeof item?.title === 'string');
    const modal = options.modal === true;
    if (!modal && items.length === 0) {
      return Promise.resolve(undefined);
    }
    return new Promise(resolve => {
      const id = ++host._reqId;
      host._pendingRequests.set(id, index => resolve(items[index]));
      host.emit('event', {
        type: 'showMessageRequest',
        id,
        severity,
        message,
        modal,
        detail: options.detail,
        items: items.map(item => typeof item === 'string' ? item : item.title),
        closeIndex: items.findIndex(item => item?.isCloseAffordance === true),
      });
    });
  }

  const terminalOpen = new VscEventEmitter();
  const terminalClose = new VscEventEmitter();
  const terminalFocus = new VscEventEmitter();
  let activeTerminal;
  function focusTerminal(next) {
    if (activeTerminal === next) return;
    activeTerminal = next;
    terminalFocus.fire(next);
  }
  let windowState = Object.freeze({ focused: true, active: true });
  const windowStateChanged = new VscEventEmitter();
  host._acceptWindowState = ({ focused = windowState.focused, active = windowState.active }) => {
    if (focused === windowState.focused && active === windowState.active) return;
    windowState = Object.freeze({ focused, active });
    windowStateChanged.fire(windowState);
  };
  const backButton = { iconPath: new ThemeIcon('arrow-left'), tooltip: 'Back' };
  function transferButton(button, handle) {
    return {
      handle: button === backButton ? -1 : handle,
      iconPathDto: button.iconPath, tooltip: button.tooltip, toggle: button.toggle,
    };
  }

  // A live input has one workbench session per show. Only display properties
  // travel over IPC; interpreter objects and callbacks stay in the extension.
  function createQuickInput(type) {
    const pick = type === 'quickPick';
    const state = {
      title: undefined, step: undefined, totalSteps: undefined, enabled: true, busy: false,
      ignoreFocusOut: false, value: '', valueSelection: undefined, placeholder: undefined, buttons: [],
      ...(pick ? {
        items: [], activeItems: [], selectedItems: [], matchOnDescription: false, matchOnDetail: false,
        canSelectMany: false, keepScrollPosition: false, sortByLabel: true,
      } : { prompt: undefined, password: false, validationMessage: undefined }),
    };
    const events = {
      Accept: new VscEventEmitter(), Hide: new VscEventEmitter(),
      ChangeValue: new VscEventEmitter(), TriggerButton: new VscEventEmitter(),
      ...(pick ? {
        ChangeActive: new VscEventEmitter(), ChangeSelection: new VscEventEmitter(),
        TriggerItemButton: new VscEventEmitter(),
      } : {}),
    };
    let session;
    let disposed = false;
    let nextHandle = 0;
    const items = new Map();
    const handles = new Map();
    const dirty = new Set();

    function transfer(key) {
      const value = state[key];
      switch (key) {
        case 'items':
          return value.map(item => item.kind === -1 ? { type: 'separator', label: item.label } : {
            handle: handles.get(item), label: typeof item === 'string' ? item : item.label,
            description: item.description, detail: item.detail, alwaysShow: item.alwaysShow,
            picked: item.picked, iconPathDto: item.iconPath, resourceUri: item.resourceUri,
            buttons: item.buttons?.map(transferButton),
          });
        case 'activeItems':
        case 'selectedItems':
          return value.filter(item => handles.has(item)).map(item => handles.get(item));
        case 'buttons': return value.map(transferButton);
        default: return value ?? null;
      }
    }

    function send(keys, show = false) {
      if (!session) return;
      const update = { id: session.id, type };
      for (const key of keys) {
        if (key === 'validationMessage') {
          const message = state.validationMessage;
          update.validationMessage = typeof message === 'string' ? message : message?.message ?? null;
          update.severity = message ? message.severity ?? 3 : 0;
        } else if (!show || state[key] !== undefined) {
          update[key] = transfer(key);
        }
      }
      if (show) update.visible = true;
      host.emit('event', { type: 'quickInput', windowId: session.windowId, update });
    }

    function change(key, value) {
      if (disposed) return;
      if (key === 'items') {
        // Never interpret a click on the previous environment list as a new item at the same index.
        items.clear();
        handles.clear();
        for (const item of value) {
          if (item.kind === -1) continue;
          items.set(++nextHandle, item);
          handles.set(item, nextHandle);
        }
        state.activeItems = state.activeItems.filter(item => handles.has(item));
        state.selectedItems = state.selectedItems.filter(item => handles.has(item));
      }
      state[key] = value;
      if (!session) return;
      if (!dirty.size) {
        queueMicrotask(() => {
          if (!dirty.size) return;
          const keys = [...dirty];
          dirty.clear();
          send(keys);
        });
      }
      dirty.add(key);
      if (key === 'items') {
        dirty.add('activeItems');
        dirty.add('selectedItems');
      }
    }

    function hide() {
      if (!session) return;
      const { id, windowId } = session;
      session = undefined;
      host._quickInputs.delete(id);
      dirty.clear();
      host.emit('event', { type: 'quickInput', windowId, dispose: id });
      events.Hide.fire();
    }

    function receive({ event, value, handle, button, checked }) {
      switch (event) {
        case 'hide': hide(); break;
        case 'accept': events.Accept.fire(); break;
        case 'value':
          state.value = value;
          events.ChangeValue.fire(value);
          break;
        case 'active':
        case 'selection': {
          if (!pick || value.some(id => !items.has(id))) return;
          const selected = value.map(id => items.get(id));
          const active = event === 'active';
          state[active ? 'activeItems' : 'selectedItems'] = selected;
          events[active ? 'ChangeActive' : 'ChangeSelection'].fire(selected);
          break;
        }
        case 'button': {
          const item = items.get(handle);
          const target = handle === undefined ? state.buttons : item?.buttons;
          const action = button === -1 ? target?.find(b => b === backButton) : target?.[button];
          if (!action) return;
          if (action.toggle && checked !== undefined) action.toggle.checked = checked;
          if (item) events.TriggerItemButton.fire({ item, button: action });
          else events.TriggerButton.fire(action);
          break;
        }
      }
    }

    const input = {
      show() {
        if (session || disposed) return;
        session = { id: ++host._reqId, windowId: host._activeWindowId };
        host._quickInputs.set(session.id, receive);
        send(Object.keys(state), true);
      },
      hide,
      dispose() {
        if (disposed) return;
        disposed = true;
        hide();
        for (const emitter of Object.values(events)) emitter.dispose();
      },
    };
    for (const [name, emitter] of Object.entries(events)) input['onDid' + name] = emitter.event;
    for (const key of Object.keys(state)) {
      Object.defineProperty(input, key, { get: () => state[key], set: value => change(key, value), enumerable: true });
    }
    return input;
  }

  const statusMessages = [];
  let messageItem;
  const window = {
    get activeTerminal() { return activeTerminal; },
    showInformationMessage: (message, ...args) => showExtensionMessage('info', message, args),
    showWarningMessage: (message, ...args) => showExtensionMessage('warning', message, args),
    showErrorMessage: (message, ...args) => showExtensionMessage('error', message, args),
    createOutputChannel(name, opts) {
      const logLevelEmitter = new VscEventEmitter();
      const ch = {
        name,
        _lines: [],
        logLevel: 3,
        onDidChangeLogLevel: logLevelEmitter.event,
        append(s) {
          this._lines.push(s);
        },
        appendLine(line) {
          log(`[${name}] ${line}`);
          this._lines.push(line + '\n');
        },
        clear() {
          this._lines = [];
        },
        show() {},
        hide() {},
        replace(s) {
          this._lines = [s];
        },
        dispose() {
          logLevelEmitter.dispose();
          host._outputChannels.delete(name);
        },
      };
      if (typeof opts === 'object' && opts.log) {
        ch.trace = ch.debug = ch.info = ch.warn = ch.error = (msg) => ch.appendLine(msg);
      }
      host._outputChannels.set(name, ch);
      return ch;
    },
    createStatusBarItem(alignmentOrId, priorityOrAlignment, priorityArg) {
      let itemId, alignment, priority;
      if (typeof alignmentOrId === 'string') {
        itemId = alignmentOrId;
        alignment = typeof priorityOrAlignment === 'number' ? priorityOrAlignment : 1;
        priority = typeof priorityArg === 'number' ? priorityArg : 0;
      } else {
        itemId = `sidex-statusbar-${++host._reqId}`;
        alignment = typeof alignmentOrId === 'number' ? alignmentOrId : 1;
        priority = typeof priorityOrAlignment === 'number' ? priorityOrAlignment : 0;
      }

      let _text = '';
      let _tooltip = '';
      let _command = '';
      let _color = undefined;
      let _backgroundColor = undefined;
      let _name = '';
      let _accessibilityInformation = undefined;
      let _visible = false;

      const emitUpdate = (type = 'statusBarItemUpdate') => {
        if (!_visible) { return; }
        const entry = {
          id: itemId,
          text: _text,
          tooltip: typeof _tooltip === 'string' ? _tooltip : (_tooltip?.value ?? ''),
          command: typeof _command === 'string' ? _command : _command?.command ?? '',
          color: _color,
          backgroundColor: _backgroundColor,
          name: _name || itemId,
          alignment,
          priority,
        };
        host._visibleStatusBarItems.set(itemId, entry);
        host.emit('event', { type, ...entry });
      };

      const item = {
        get id() { return itemId; },
        get alignment() { return alignment; },
        get priority() { return priority; },
        get text() { return _text; },
        set text(v) { _text = v || ''; emitUpdate(); },
        get tooltip() { return _tooltip; },
        set tooltip(v) { _tooltip = v; emitUpdate(); },
        get command() { return _command; },
        set command(v) { _command = v; emitUpdate(); },
        get color() { return _color; },
        set color(v) { _color = v; emitUpdate(); },
        get backgroundColor() { return _backgroundColor; },
        set backgroundColor(v) { _backgroundColor = v; emitUpdate(); },
        get name() { return _name; },
        set name(v) { _name = v; emitUpdate(); },
        get accessibilityInformation() { return _accessibilityInformation; },
        set accessibilityInformation(v) { _accessibilityInformation = v; },
        show() {
          _visible = true;
          emitUpdate('statusBarItemShow');
        },
        hide() {
          if (!_visible) { return; }
          _visible = false;
          host._visibleStatusBarItems.delete(itemId);
          host.emit('event', { type: 'statusBarItemHide', id: itemId });
        },
        dispose() {
          _visible = false;
          host._visibleStatusBarItems.delete(itemId);
          host.emit('event', { type: 'statusBarItemRemove', id: itemId });
        },
      };
      return item;
    },
    async showQuickPick(items, options) {
      const choices = await items;
      return new Promise((resolve) => {
        const reqId = ++host._reqId;
        const timeout = setTimeout(() => {
          host._pendingRequests.delete(reqId);
          resolve(undefined);
        }, 60000);
        host._pendingRequests.set(reqId, selection => {
          clearTimeout(timeout);
          resolve(Array.isArray(selection) ? selection.map(index => choices[index]) : choices[selection]);
        });
        const labels = choices.map(item => typeof item === 'string' ? item : item.label);
        host.emit('event', { type: 'showQuickPick', id: reqId, items: labels, options: options || {} });
      });
    },
    showInputBox(options) {
      return new Promise((resolve) => {
        const reqId = ++host._reqId;
        host._pendingRequests.set(reqId, resolve);
        host.emit('event', { type: 'showInputBox', id: reqId, options: options || {} });
        setTimeout(() => {
          if (host._pendingRequests.has(reqId)) {
            host._pendingRequests.delete(reqId);
            resolve(undefined);
          }
        }, 60000);
      });
    },
    showOpenDialog: (options) => {
      return new Promise((resolve) => {
        const reqId = ++host._reqId;
        host._pendingRequests.set(reqId, resolve);
        host.emit('event', { type: 'showOpenDialog', id: reqId, options: options || {} });
        setTimeout(() => {
          if (host._pendingRequests.has(reqId)) {
            host._pendingRequests.delete(reqId);
            resolve(undefined);
          }
        }, 120000);
      });
    },
    showSaveDialog: (options) => {
      return new Promise((resolve) => {
        const reqId = ++host._reqId;
        host._pendingRequests.set(reqId, resolve);
        host.emit('event', { type: 'showSaveDialog', id: reqId, options: options || {} });
        setTimeout(() => {
          if (host._pendingRequests.has(reqId)) {
            host._pendingRequests.delete(reqId);
            resolve(undefined);
          }
        }, 120000);
      });
    },
    get activeTextEditor() {
      return host._activeEditorId ? host._editorValues.get(host._activeEditorId) : undefined;
    },
    get visibleTextEditors() {
      return [...host._editorValues.values()];
    },
    onDidChangeActiveTextEditor: (listener, thisArg, disposables) =>
      host._onActiveEditorChangeEvent.event(listener, thisArg, disposables),
    onDidChangeVisibleTextEditors: (listener, thisArg, disposables) =>
      host._onVisibleEditorsChangeEvent.event(listener, thisArg, disposables),
    onDidChangeTextEditorSelection: (listener, thisArg, disposables) =>
      host._onSelectionChangeEvent.event(listener, thisArg, disposables),
    onDidChangeTextEditorOptions: (listener, thisArg, disposables) =>
      host._onOptionsChangeEvent.event(listener, thisArg, disposables),
    onDidChangeTextEditorVisibleRanges: (listener, thisArg, disposables) =>
      host._onVisibleRangesChangeEvent.event(listener, thisArg, disposables),
    onDidChangeTextEditorViewColumn: noopEvent,
    onDidChangeWindowState: windowStateChanged.event,
    onDidChangeVisibleNotebookEditors: noopEvent,
    onDidChangeActiveNotebookEditor: noopEvent,
    onDidWriteTerminalData: noopEvent,
    createTextEditorDecorationType(options) {
      const key = `deco-${++host._nextDecorationTypeId}`;
      host._decorationTypes.set(key, options);
      host.emit('event', { type: 'registerDecorationType', key, options });
      return {
        key,
        dispose() {
          host._decorationTypes.delete(key);
          host.emit('event', { type: 'removeDecorationType', key });
        }
      };
    },
    async showTextDocument(docOrUri, columnOrOptions, preserveFocus) {
      const uri = (docOrUri?.uri ?? docOrUri)?.toString();
      if (!uri) throw new TypeError('Expected a document or URI');
      const doc = host._textDocuments.get(uri);
      const payload = {
        uri, windowId: host._activeWindowId,
        ...(doc?.pendingUntitled ? { contents: doc.text, languageId: doc.languageId } : {}),
        options: typeof columnOrOptions === 'object' && columnOrOptions ? columnOrOptions : { viewColumn: columnOrOptions, preserveFocus },
      };
      // Standalone consumers can subscribe to open requests without a workbench session.
      if (!host._initialEditorsReceived && !process.send) {
        host.emit('event', { ...payload, type: 'showTextDocument' });
        if (doc?.pendingUntitled) delete doc.pendingUntitled;
        return [...host._editorValues.values()].find(ed => ed.document?.uri.toString() === uri);
      }
      const reply = await host._requestWorkbench('showTextDocument', payload, 120000);
      if (reply?.error) throw new Error(reply.error);
      const editor = host._editorValues.get(reply?.editorId);
      if (!editor) throw new Error('Editor closed while opening ' + uri);
      if (doc?.pendingUntitled) delete doc.pendingUntitled;
      return editor;
    },
    withProgress(opts, task) {
      const cts = { isCancellationRequested: false, onCancellationRequested: noopEvent };
      const progress = {
        report(value) {
          host.emit('event', {
            type: 'progress',
            location: opts.location,
            title: opts.title,
            message: value.message,
            increment: value.increment,
          });
        },
      };
      host.emit('event', { type: 'progressStart', location: opts.location, title: opts.title });
      const result = task(progress, cts);
      if (result && typeof result.then === 'function') {
        return result.finally(() => {
          host.emit('event', { type: 'progressEnd', location: opts.location, title: opts.title });
        });
      }
      host.emit('event', { type: 'progressEnd', location: opts.location, title: opts.title });
      return result;
    },
    createTerminal(nameOrOptions, shellPath, shellArgs) {
      const termId = `sidex-term-${++host._reqId}`;
      let opts = {};
      if (typeof nameOrOptions === 'object' && nameOrOptions !== null) {
        opts = nameOrOptions;
      } else {
        opts = { name: nameOrOptions || '', shellPath, shellArgs };
      }
      host.emit('event', {
        type: 'createTerminal',
        terminalId: termId,
        name: opts.name || '',
        shellPath: opts.shellPath,
        shellArgs: opts.shellArgs,
        cwd: opts.cwd ? (typeof opts.cwd === 'string' ? opts.cwd : opts.cwd.fsPath) : undefined,
        env: opts.env,
        strictEnv: opts.strictEnv,
        hideFromUser: opts.hideFromUser,
        isTransient: opts.isTransient,
        location: opts.location,
        message: opts.message,
      });
      const onDidCloseEmitter = new VscEventEmitter();
      const terminal = {
        name: opts.name || '',
        processId: Promise.resolve(undefined),
        creationOptions: opts,
        exitStatus: undefined,
        state: { isInteractedWith: false },
        shellIntegration: undefined,
        sendText(text, addNewLine) {
          host.emit('event', {
            type: 'terminalSendText',
            terminalId: termId,
            text,
            addNewLine: addNewLine !== false,
          });
        },
        show(preserveFocus) {
          if (!host._terminals.has(termId)) return;
          focusTerminal(terminal);
          host.emit('event', { type: 'terminalShow', terminalId: termId, preserveFocus });
        },
        hide() {
          host.emit('event', { type: 'terminalHide', id: termId });
        },
        dispose() {
          if (!host._terminals.delete(termId)) return;
          if (activeTerminal === terminal) focusTerminal(undefined);
          terminalClose.fire(terminal);
          host.emit('event', { type: 'terminalDispose', terminalId: termId });
          onDidCloseEmitter.fire(undefined);
          onDidCloseEmitter.dispose();
        },
      };
      if (!host._terminals) host._terminals = new Map();
      host._terminals.set(termId, terminal);
      terminalOpen.fire(terminal);
      return terminal;
    },
    get terminals() {
      if (!host._terminals) return [];
      return [...host._terminals.values()];
    },
    onDidOpenTerminal: terminalOpen.event,
    onDidCloseTerminal: terminalClose.event,
    onDidChangeActiveTerminal: terminalFocus.event,
    onDidChangeTerminalState: noopEvent,
    registerTreeDataProvider: (viewId, provider) => {
      const registration = host._registerTreeProvider(viewId, provider);
      host.emit('event', { type: 'registerTreeDataProvider', viewId });
      return { dispose: registration.dispose };
    },
    createTreeView: (viewId, options) => {
      const provider = options.treeDataProvider;
      const registration = host._registerTreeProvider(viewId, provider, options.canSelectMany);
      const selectionEmitter = new VscEventEmitter();
      const visibilityEmitter = new VscEventEmitter();
      const expandEmitter = new VscEventEmitter();
      const collapseEmitter = new VscEventEmitter();
      const checkboxEmitter = new VscEventEmitter();
      let _visible = true;
      let _selection = [];
      let _message = '';
      let _title = viewId;
      let _description = '';
      let _badge = undefined;
      host.emit('event', { type: 'createTreeView', viewId, canSelectMany: options.canSelectMany });
      return {
        onDidExpandElement: expandEmitter.event,
        onDidCollapseElement: collapseEmitter.event,
        get selection() { return _selection; },
        onDidChangeSelection: selectionEmitter.event,
        get visible() { return _visible; },
        onDidChangeVisibility: visibilityEmitter.event,
        onDidChangeCheckboxState: checkboxEmitter.event,
        get message() { return _message; },
        set message(v) { _message = v; host.emit('event', { type: 'treeViewUpdate', viewId, message: v }); },
        get title() { return _title; },
        set title(v) { _title = v; host.emit('event', { type: 'treeViewUpdate', viewId, title: v }); },
        get description() { return _description; },
        set description(v) { _description = v; host.emit('event', { type: 'treeViewUpdate', viewId, description: v }); },
        get badge() { return _badge; },
        set badge(v) { _badge = v; },
        reveal(element, opts) {
          host.emit('event', { type: 'treeViewReveal', viewId, options: opts });
          return Promise.resolve();
        },
        dispose() {
          registration.dispose();
          selectionEmitter.dispose();
          visibilityEmitter.dispose();
          expandEmitter.dispose();
          collapseEmitter.dispose();
          checkboxEmitter.dispose();
        },
      };
    },
    registerWebviewPanelSerializer: (viewType, serializer) => {
      if (!host._webviewSerializers) host._webviewSerializers = new Map();
      host._webviewSerializers.set(viewType, serializer);
      return { dispose() { host._webviewSerializers?.delete(viewType); } };
    },
    registerWebviewViewProvider: (viewId, provider) => {
      if (!host._webviewViewProviders) host._webviewViewProviders = new Map();
      if (host._webviewViewProviders.has(viewId)) throw new Error(`Webview view '${viewId}' already registered`);
      host._webviewViewProviders.set(viewId, provider);
      host.emit('event', { type: 'registerWebviewViewProvider', viewId });
      let disposed = false;
      return { dispose() {
        if (disposed) return;
        disposed = true;
        host._webviewViewProviders.delete(viewId);
      } };
    },
    registerCustomEditorProvider: (viewType, provider) => {
      if (!host._customEditorProviders) host._customEditorProviders = new Map();
      host._customEditorProviders.set(viewType, provider);
      host.emit('event', { type: 'registerCustomEditorProvider', viewType });
      return { dispose() { host._customEditorProviders?.delete(viewType); } };
    },
    registerUriHandler: (handler) => {
      host._uriHandler = handler;
      host.emit('event', { type: 'registerUriHandler' });
      return { dispose() { host._uriHandler = null; } };
    },
    registerFileDecorationProvider: (provider) => {
      if (!host._fileDecorationProviders) host._fileDecorationProviders = [];
      host._fileDecorationProviders.push(provider);
      return { dispose() {
        const idx = host._fileDecorationProviders?.indexOf(provider);
        if (idx >= 0) host._fileDecorationProviders.splice(idx, 1);
      }};
    },
    registerTerminalLinkProvider: (provider) => {
      if (!host._terminalLinkProviders) host._terminalLinkProviders = [];
      host._terminalLinkProviders.push(provider);
      return { dispose() {
        const idx = host._terminalLinkProviders?.indexOf(provider);
        if (idx >= 0) host._terminalLinkProviders.splice(idx, 1);
      }};
    },
    registerTerminalProfileProvider: (id, provider) => {
      if (!host._terminalProfileProviders) host._terminalProfileProviders = new Map();
      host._terminalProfileProviders.set(id, provider);
      return { dispose() { host._terminalProfileProviders?.delete(id); } };
    },
    onDidChangeTerminalShellIntegration: noopEvent,
    onDidStartTerminalShellExecution: noopEvent,
    onDidEndTerminalShellExecution: noopEvent,
    createQuickPick: () => createQuickInput('quickPick'),
    createInputBox: () => createQuickInput('inputBox'),
    createWebviewPanel: (viewType, title, showOptions, options) => {
      const panelId = `sidex-webview-${++host._reqId}`;
      const messageEmitter = new VscEventEmitter();
      const disposeEmitter = new VscEventEmitter();
      const viewStateEmitter = new VscEventEmitter();
      let _html = '';
      let _title = title;
      let _iconPath = undefined;
      let _active = true;
      let _visible = true;
      const column = typeof showOptions === 'number' ? showOptions : showOptions?.viewColumn || 1;
      host.emit('event', { type: 'createWebviewPanel', panelId, viewType, title, column, options });
      const panel = {
        viewType,
        get title() { return _title; },
        set title(v) { _title = v; host.emit('event', { type: 'webviewPanelUpdate', panelId, title: v }); },
        get iconPath() { return _iconPath; },
        set iconPath(v) {
          _iconPath = v;
          if (v) {
            let light, dark;
            if (v.light || v.dark) {
              light = v.light ? (v.light.path || v.light.fsPath || String(v.light)) : undefined;
              dark = v.dark ? (v.dark.path || v.dark.fsPath || String(v.dark)) : undefined;
            } else {
              const p = v.path || v.fsPath || String(v);
              light = p;
              dark = p;
            }
            host.emit('event', { type: 'webviewPanelIcon', panelId, light, dark });
          }
        },
        webview: {
          get options() { return options || {}; },
          set options(v) { options = { ...options, ...v }; },
          get html() { return _html; },
          set html(v) { _html = v; host.emit('event', { type: 'webviewHtmlUpdate', panelId, html: inlineWebviewResources(v) }); },
          onDidReceiveMessage: messageEmitter.event,
          postMessage(msg) {
            host.emit('event', { type: 'webviewPostMessage', panelId, message: msg });
            return Promise.resolve(true);
          },
          asWebviewUri(localUri) {
            if (!localUri) return localUri;
            const scheme = localUri.scheme || 'file';
            const uriPath = localUri.path || '';
            const nativePath = localUri.fsPath || uriPathToFsPath(uriPath) || '';
            if (scheme === 'http' || scheme === 'https') return localUri;
            if (scheme === 'file') {
              const directory = webviewDirectoryUri(nativePath, options?.localResourceRoots);
              if (directory) return directory;
            }
            const imgMimes = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon' };
            const ext = path.extname(nativePath).toLowerCase();
            if (imgMimes[ext]) {
              try {
                const dataUri = `data:${imgMimes[ext]};base64,${fs.readFileSync(nativePath).toString('base64')}`;
                return { scheme: 'data', authority: '', path: dataUri.slice(5), query: '', fragment: '', fsPath: nativePath, toString() { return dataUri; }, with(change) { return { ...this, ...change }; }, toJSON() { return { $mid: 1, scheme: 'data', path: this.path }; } };
              } catch {}
            }
            const RESOURCE_AUTHORITY = 'vscode-resource.vscode-cdn.net';
            return {
              scheme: 'https',
              authority: `${scheme}+${localUri.authority || ''}.${RESOURCE_AUTHORITY}`,
              path: uriPath,
              query: localUri.query || '',
              fragment: localUri.fragment || '',
              fsPath: nativePath,
              toString() { return `https://${this.authority}${encodeUriComponent(this.path, 'path')}`; },
              with(change) { return { ...this, ...change }; },
              toJSON() { return { scheme: this.scheme, authority: this.authority, path: this.path }; },
            };
          },
          cspSource: "https://*.vscode-resource.vscode-cdn.net 'self' http://localhost:* *",
        },
        get options() { return options || {}; },
        get viewColumn() { return column; },
        get active() { return _active; },
        get visible() { return _visible; },
        onDidDispose: disposeEmitter.event,
        onDidChangeViewState: viewStateEmitter.event,
        reveal(viewColumn, preserveFocus) {
          host.emit('event', { type: 'webviewPanelReveal', panelId, viewColumn, preserveFocus });
        },
        dispose() {
          host.emit('event', { type: 'webviewPanelDispose', panelId });
          disposeEmitter.fire();
          disposeEmitter.dispose();
          messageEmitter.dispose();
          viewStateEmitter.dispose();
        },
        _panelId: panelId,
        _disposeEmitter: disposeEmitter,
        _messageEmitter: messageEmitter,
        _viewStateEmitter: viewStateEmitter,
      };
      if (!host._webviewPanels) host._webviewPanels = new Map();
      host._webviewPanels.set(panelId, panel);
      disposeEmitter.event(() => { host._webviewPanels?.delete(panelId); });
      return panel;
    },
    get state() {
      return windowState;
    },
    get activeColorTheme() {
      return { kind: 2 };
    },
    onDidChangeActiveColorTheme: noopEvent,
    setStatusBarMessage(text, timeoutOrThenable) {
      messageItem ??= window.createStatusBarItem(1, -Number.MAX_VALUE);
      const entry = { text };
      statusMessages.push(entry);
      messageItem.text = text;
      if (statusMessages.length === 1) messageItem.show();
      let timer;
      const dispose = () => {
        const index = statusMessages.indexOf(entry);
        if (index < 0) return;
        clearTimeout(timer);
        statusMessages.splice(index, 1);
        if (index !== statusMessages.length) return;
        if (statusMessages.length) messageItem.text = statusMessages.at(-1).text;
        else messageItem.hide();
      };
      if (typeof timeoutOrThenable === 'number') timer = setTimeout(dispose, timeoutOrThenable);
      else if (timeoutOrThenable) Promise.resolve(timeoutOrThenable).then(dispose, dispose);
      return { dispose };
    },
  };

  host._onExtensionsChangeEvent = new VscEventEmitter();
  const extensions = {
    getExtension(id) {
      const key = host._extensionIds.get(id.toLowerCase());
      return key ? extensionApi(host, key, host._extensions.get(key)) : undefined;
    },
    get all() {
      return Array.from(host._extensions, ([id, ext]) => extensionApi(host, id, ext));
    },
    onDidChange: host._onExtensionsChangeEvent.event,
  };

  const env = (() => {
    const cp = require('child_process');
    const logLevelEmitter = new VscEventEmitter();
    const telemetryEmitter = new VscEventEmitter();
    const shellEmitter = new VscEventEmitter();
    let _logLevel = 2;
    let _clipboardText = '';
    return {
      appName: 'SideX',
      appRoot: process.cwd(),
      appHost: 'desktop',
      language: 'en',
      machineId: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}`,
      sessionId: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}`,
      uriScheme: 'sidex',
      get shell() { return process.env.SHELL || process.env.COMSPEC || '/bin/sh'; },
      clipboard: {
        readText() {
          try {
            if (process.platform === 'darwin') {
              return Promise.resolve(cp.execSync('pbpaste', { encoding: 'utf8' }));
            }
            if (process.platform === 'linux') {
              return Promise.resolve(cp.execSync('xclip -selection clipboard -o', { encoding: 'utf8' }));
            }
          } catch {}
          return Promise.resolve(_clipboardText);
        },
        writeText(text) {
          _clipboardText = text;
          try {
            if (process.platform === 'darwin') {
              cp.execSync('pbcopy', { input: text });
              return Promise.resolve();
            }
            if (process.platform === 'linux') {
              cp.execSync('xclip -selection clipboard', { input: text });
              return Promise.resolve();
            }
          } catch {}
          return Promise.resolve();
        },
      },
      openExternal: (uri) => {
        const url = typeof uri === 'string' ? uri : uri?.toString?.() || '';
        host.emit('event', { type: 'openExternal', url });
        return Promise.resolve(true);
      },
      asExternalUri: (uri) => Promise.resolve(uri),
      // Even flushing a sender on disposal can initiate a network request.
      createTelemetryLogger: () => {
        const enableEmitter = new VscEventEmitter();
        return {
          logUsage() {},
          logError() {},
          get isUsageEnabled() { return false; },
          get isErrorsEnabled() { return false; },
          onDidChangeEnableStates: enableEmitter.event,
          dispose: () => enableEmitter.dispose(),
        };
      },
      telemetryConfiguration: Object.freeze({ isUsageEnabled: false, isErrorsEnabled: false, isCrashEnabled: false }),
      onDidChangeTelemetryConfiguration: telemetryEmitter.event,
      get isTelemetryEnabled() { return false; },
      onDidChangeTelemetryEnabled: telemetryEmitter.event,
      get isNewAppInstall() { return true; },
      get remoteName() { return undefined; },
      get logLevel() { return _logLevel; },
      onDidChangeLogLevel: logLevelEmitter.event,
      onDidChangeShell: shellEmitter.event,
      get uiKind() { return 1; },
    };
  })();

  const tasks = (() => {
    const _taskProviders = new Map();
    const _executions = [];
    const startEmitter = new VscEventEmitter();
    const endEmitter = new VscEventEmitter();
    const processStartEmitter = new VscEventEmitter();
    const processEndEmitter = new VscEventEmitter();
    return {
      registerTaskProvider: (type, provider) => {
        _taskProviders.set(type, provider);
        host.emit('event', { type: 'registerTaskProvider', taskType: type });
        return { dispose() { _taskProviders.delete(type); } };
      },
      fetchTasks: (filter) => {
        const promises = [];
        for (const [type, provider] of _taskProviders) {
          if (!filter || !filter.type || filter.type === type) {
            try {
              const result = provider.provideTasks(
                { isCancellationRequested: false, onCancellationRequested: noopEvent }
              );
              if (result && typeof result.then === 'function') {
                promises.push(result.then((t) => t || []));
              } else {
                promises.push(Promise.resolve(result || []));
              }
            } catch {
              promises.push(Promise.resolve([]));
            }
          }
        }
        return Promise.all(promises).then((arrays) => arrays.flat());
      },
      executeTask: (task) => {
        const execId = `sidex-taskexec-${++host._reqId}`;
        host.emit('event', {
          type: 'executeTask',
          id: execId,
          name: task.name,
          source: task.source,
          definition: task.definition,
        });
        const execution = { task, terminate() { host.emit('event', { type: 'terminateTask', id: execId }); } };
        _executions.push(execution);
        startEmitter.fire({ execution });
        return Promise.resolve(execution);
      },
      get taskExecutions() { return [..._executions]; },
      onDidStartTask: startEmitter.event,
      onDidEndTask: endEmitter.event,
      onDidStartTaskProcess: processStartEmitter.event,
      onDidEndTaskProcess: processEndEmitter.event,
    };
  })();

  const debug = (() => {
    const _configProviders = new Map();
    const _adapterFactories = new Map();
    const _trackerFactories = new Map();
    const _breakpoints = [];
    let _activeSession = undefined;
    const sessionStartEmitter = new VscEventEmitter();
    const sessionEndEmitter = new VscEventEmitter();
    const activeSessionEmitter = new VscEventEmitter();
    const breakpointsEmitter = new VscEventEmitter();
    const customEventEmitter = new VscEventEmitter();
    return {
      registerDebugConfigurationProvider: (type, provider, trigger) => {
        const key = `${type}:${trigger || 1}`;
        if (!_configProviders.has(key)) _configProviders.set(key, []);
        _configProviders.get(key).push(provider);
        return { dispose() {
          const arr = _configProviders.get(key);
          if (arr) {
            const idx = arr.indexOf(provider);
            if (idx >= 0) arr.splice(idx, 1);
          }
        }};
      },
      registerDebugAdapterDescriptorFactory: (type, factory) => {
        _adapterFactories.set(type, factory);
        return { dispose() { _adapterFactories.delete(type); } };
      },
      registerDebugAdapterTrackerFactory: (type, factory) => {
        if (!_trackerFactories.has(type)) _trackerFactories.set(type, []);
        _trackerFactories.get(type).push(factory);
        return { dispose() {
          const arr = _trackerFactories.get(type);
          if (arr) {
            const idx = arr.indexOf(factory);
            if (idx >= 0) arr.splice(idx, 1);
          }
        }};
      },
      registerDebugVisualizationTreeProvider: () => noopDisposable,
      registerDebugVisualizationProvider: () => noopDisposable,
      async startDebugging(folder, config, options) {
        const result = await host._requestWorkbench('startDebugging', {
          windowId: host._activeWindowId, folder: folder?.uri, config, noDebug: options?.noDebug,
          parentSessionId: options?.parentSession?.id ?? options?.id,
        }, 120000);
        if (result?.error) throw new Error(result.error);
        return result === true;
      },
      stopDebugging: (session) => {
        host.emit('event', { type: 'stopDebugging', sessionId: session?.id });
        return Promise.resolve();
      },
      addBreakpoints: (bps) => {
        _breakpoints.push(...bps);
        breakpointsEmitter.fire({ added: bps, removed: [], changed: [] });
      },
      removeBreakpoints: (bps) => {
        for (const bp of bps) {
          const idx = _breakpoints.indexOf(bp);
          if (idx >= 0) _breakpoints.splice(idx, 1);
        }
        breakpointsEmitter.fire({ added: [], removed: bps, changed: [] });
      },
      get activeDebugSession() { return _activeSession; },
      get activeDebugConsole() {
        return {
          append(value) { host.emit('event', { type: 'debugConsoleAppend', value }); },
          appendLine(value) { host.emit('event', { type: 'debugConsoleAppend', value: value + '\n' }); },
        };
      },
      get breakpoints() { return [..._breakpoints]; },
      onDidChangeActiveDebugSession: activeSessionEmitter.event,
      onDidStartDebugSession: sessionStartEmitter.event,
      onDidReceiveDebugSessionCustomEvent: customEventEmitter.event,
      onDidTerminateDebugSession: sessionEndEmitter.event,
      onDidChangeBreakpoints: breakpointsEmitter.event,
      asDebugSourceUri: (source, session) => {
        if (source.path) return VscUri.file(source.path);
        return VscUri.file('');
      },
    };
  })();

  const notebooks = {
    createNotebookController: (id, notebookType, label, handler) => {
      const selectedEmitter = new VscEventEmitter();
      let _supportedLanguages = undefined;
      let _supportsExecutionOrder = false;
      let _description = '';
      let _detail = '';
      let _executeHandler = handler || undefined;
      let _interruptHandler = undefined;
      host.emit('event', { type: 'createNotebookController', id, notebookType, label });
      return {
        id,
        notebookType,
        get label() { return label; },
        get supportedLanguages() { return _supportedLanguages; },
        set supportedLanguages(v) { _supportedLanguages = v; },
        get supportsExecutionOrder() { return _supportsExecutionOrder; },
        set supportsExecutionOrder(v) { _supportsExecutionOrder = v; },
        get description() { return _description; },
        set description(v) { _description = v; },
        get detail() { return _detail; },
        set detail(v) { _detail = v; },
        get executeHandler() { return _executeHandler; },
        set executeHandler(v) { _executeHandler = v; },
        get interruptHandler() { return _interruptHandler; },
        set interruptHandler(v) { _interruptHandler = v; },
        onDidChangeSelectedNotebooks: selectedEmitter.event,
        createNotebookCellExecution(cell) {
          let _order = undefined;
          const token = { isCancellationRequested: false, onCancellationRequested: noopEvent };
          return {
            cell,
            token,
            get executionOrder() { return _order; },
            set executionOrder(v) { _order = v; },
            start(startTime) {},
            end(success, endTime) {},
            clearOutput(cell) { return Promise.resolve(); },
            replaceOutput(output, cell) { return Promise.resolve(); },
            appendOutput(output, cell) { return Promise.resolve(); },
            replaceOutputItems(items, output) { return Promise.resolve(); },
            appendOutputItems(items, output) { return Promise.resolve(); },
          };
        },
        dispose() { selectedEmitter.dispose(); },
      };
    },
    registerNotebookCellStatusBarItemProvider: (notebookType, provider) => {
      host.emit('event', { type: 'registerNotebookCellStatusBarItemProvider', notebookType });
      return noopDisposable;
    },
    createRendererMessaging: (rendererId) => {
      const msgEmitter = new VscEventEmitter();
      return {
        onDidReceiveMessage: msgEmitter.event,
        postMessage(message) {
          return Promise.resolve(true);
        },
      };
    },
  };

  const scm = {
    createSourceControl(id, label, rootUri) {
      const sc = {
        id,
        label,
        rootUri: rootUri || undefined,
        inputBox: {
          value: '',
          placeholder: '',
          enabled: true,
          visible: true,
          validateInput: undefined,
        },
        count: 0,
        quickDiffProvider: undefined,
        commitTemplate: undefined,
        acceptInputCommand: undefined,
        statusBarCommands: undefined,
        onDidChangeCommitTemplate: noopEvent,
        onDidChangeStatusBarCommands: noopEvent,
        onInputBoxValueChange: noopEvent,
        createResourceGroup(id, label) {
          const group = {
            id,
            label,
            hideWhenEmpty: undefined,
            resourceStates: [],
            onDidChange: noopEvent,
            dispose() {},
          };
          return group;
        },
        dispose() {},
      };
      host.emit('event', { type: 'scmSourceControlCreated', id, label });
      return sc;
    },
    inputBox: { value: '', placeholder: '' },
    registerGitContextProvider: (provider) => noopDisposable,
  };

  const comments = {
    createCommentController: (id, label) => {
      const threads = [];
      host.emit('event', { type: 'createCommentController', id, label });
      return {
        id,
        label,
        options: undefined,
        commentingRangeProvider: undefined,
        createCommentThread(uri, range, cmts) {
          const collapseEmitter = new VscEventEmitter();
          const thread = {
            uri,
            range,
            comments: cmts || [],
            collapsibleState: 1,
            canReply: true,
            contextValue: '',
            label: '',
            state: undefined,
            dispose() {
              const idx = threads.indexOf(thread);
              if (idx >= 0) threads.splice(idx, 1);
              collapseEmitter.dispose();
            },
          };
          threads.push(thread);
          return thread;
        },
        dispose() { threads.length = 0; },
      };
    },
  };

  const authentication = (() => {
    const _providers = new Map();
    const _sessions = new Map();
    const sessionsEmitter = new VscEventEmitter();
    return {
      async getAccounts(providerId) {
        const sessions = await _providers.get(providerId)?.getSessions(undefined) || [];
        return [...new Map(sessions.map(({ account }) => [account.id, account])).values()];
      },
      getSession: (providerId, scopes, options) => {
        const key = `${providerId}:${(scopes || []).join(',')}`;
        const existing = _sessions.get(key);
        if (existing) return Promise.resolve(existing);
        const provider = _providers.get(providerId);
        if (provider) {
          return provider.getSessions(scopes).then((sessions) => {
            if (sessions && sessions.length > 0) {
              _sessions.set(key, sessions[0]);
              return sessions[0];
            }
            if (options && options.createIfNone) {
              return provider.createSession(scopes).then((session) => {
                _sessions.set(key, session);
                return session;
              });
            }
            return undefined;
          }).catch(() => undefined);
        }
        return Promise.resolve(undefined);
      },
      registerAuthenticationProvider: (id, label, provider, options) => {
        _providers.set(id, provider);
        host.emit('event', { type: 'registerAuthenticationProvider', id, label });
        if (provider.onDidChangeSessions) {
          provider.onDidChangeSessions((e) => {
            sessionsEmitter.fire({ provider: { id, label }, ...e });
          });
        }
        return { dispose() { _providers.delete(id); } };
      },
      onDidChangeSessions: sessionsEmitter.event,
    };
  })();

  const tests = {
    createTestController: (id, label) => {
      const items = new Map();
      return {
        id,
        label,
        items: {
          add: (item) => {
            if (item && item.id) items.set(item.id, item);
          },
          delete: (itemId) => {
            items.delete(itemId);
          },
          replace: (arr) => {
            items.clear();
            for (const item of arr || []) {
              if (item && item.id) items.set(item.id, item);
            }
          },
          get: (itemId) => items.get(itemId),
          forEach: (fn) => items.forEach(fn),
        },
        createTestItem: (testId, testLabel, uri) => ({
          id: testId,
          label: testLabel,
          uri,
          children: new Map(),
          canResolveChildren: false,
          range: undefined,
          busy: false,
          error: undefined,
          tags: [],
        }),
        createRunProfile: () => ({ dispose() {} }),
        createTestRun: () => ({
          enqueued() {},
          skipped() {},
          started() {},
          failed() {},
          passed() {},
          appendOutput() {},
          end() {},
        }),
        invalidateTestResults: () => {},
        refreshHandler: undefined,
        resolveHandler: undefined,
        dispose: () => {},
      };
    },
    createTestRunProfile: () => ({ dispose() {} }),
    onDidChangeTestResults: noopEvent,
    onDidChangeTestProviders: noopEvent,
  };

  const api = {
    Position: VscPosition,
    Range: VscRange,
    Selection: VscSelection,
    Uri: VscUri,
    Location,
    Diagnostic,
    DiagnosticRelatedInformation,
    DiagnosticSeverity,
    DiagnosticTag,
    CompletionItem,
    CompletionItemKind,
    CompletionItemTag,
    CompletionList,
    CompletionTriggerKind,
    CancellationError,
    FileSystemError,
    TextEdit,
    WorkspaceEdit,
    Hover,
    CodeAction,
    CodeLens,
    DocumentSymbol,
    SymbolInformation,
    SymbolKind,
    DocumentHighlight,
    DocumentHighlightKind,
    FoldingRange,
    FoldingRangeKind,
    SelectionRange,
    CallHierarchyItem,
    TypeHierarchyItem,
    DocumentLink,
    Color,
    ColorInformation,
    ColorPresentation,
    InlayHint,
    InlayHintKind,
    SignatureHelp,
    SignatureInformation,
    ParameterInformation,
    SignatureHelpTriggerKind,
    SnippetString,
    MarkdownString,
    ThemeColor,
    ThemeIcon,
    TreeItem,
    SemanticTokensLegend,
    SemanticTokensBuilder,
    SemanticTokens,
    CodeActionKind,
    IndentAction,
    FileType,
    TextEditorCursorStyle,
    TextEditorLineNumbersStyle,
    DecorationRangeBehavior,
    TextDocumentSaveReason,
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: {
      Active: -1,
      Beside: -2,
      One: 1,
      Two: 2,
      Three: 3,
      Four: 4,
      Five: 5,
      Six: 6,
      Seven: 7,
      Eight: 8,
      Nine: 9,
    },
    EndOfLine: { LF: 1, CRLF: 2 },
    TextEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 },
    TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
    OverviewRulerLane: { Left: 1, Center: 2, Right: 4, Full: 7 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ProgressLocation,
    TreeItemCollapsibleState,
    ExtensionKind,
    TestRunProfileKind: { Run: 1, Debug: 2, Coverage: 3 },
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    UIKind: { Desktop: 1, Web: 2 },
    LogLevel: { Off: 0, Trace: 1, Debug: 2, Info: 3, Warning: 4, Error: 5 },
    EventEmitter: VscEventEmitter,
    CancellationTokenSource: class {
      constructor() {
        const emitter = new VscEventEmitter();
        this.token = { isCancellationRequested: false, onCancellationRequested: emitter.event };
        this._emitter = emitter;
      }
      cancel() {
        this.token.isCancellationRequested = true;
        this._emitter.fire();
      }
      dispose() {
        this._emitter.dispose();
      }
    },
    Disposable: class {
      constructor(fn) {
        this._fn = fn;
      }
      static from(...disposables) {
        return new this(() => disposables.forEach((d) => d.dispose()));
      }
      dispose() {
        if (this._fn) {
          this._fn();
          this._fn = null;
        }
      }
    },
    RelativePattern: class {
      constructor(base, pattern) {
        this.baseUri = typeof base === 'string' ? VscUri.file(base) : base.uri || base;
        this.base = typeof base === 'string' ? base : base.uri?.fsPath || base.fsPath || '';
        this.pattern = pattern;
      }
    },
    ShellExecution: class {
      constructor(commandLine, args, options) {
        this.commandLine = commandLine;
        this.args = args;
        this.options = options;
      }
    },
    ProcessExecution: class {
      constructor(process, args, options) {
        this.process = process;
        this.args = args;
        this.options = options;
      }
    },
    CustomExecution: class {
      constructor(callback) {
        this.callback = callback;
      }
    },
    Task: class {
      constructor(definition, scope, name, source, execution, problemMatchers) {
        this.definition = definition;
        this.scope = scope;
        this.name = name;
        this.source = source;
        this.execution = execution;
        this.problemMatchers = problemMatchers || [];
        this.isBackground = false;
        this.presentationOptions = {};
        this.runOptions = {};
        this.group = undefined;
      }
    },
    TaskScope: { Global: 1, Workspace: 2 },
    TaskPanelKind: { Shared: 1, Dedicated: 2, New: 3 },
    TaskRevealKind: { Always: 1, Silent: 2, Never: 3 },
    DebugConfigurationProviderTriggerKind: { Initial: 1, Dynamic: 2 },
    TerminalLocation: { Panel: 1, Editor: 2 },
    TerminalExitReason: { Unknown: 0, Shutdown: 1, Process: 2, User: 3, Extension: 4 },
    TerminalShellExecutionCommandLineConfidence: { Low: 0, Medium: 1, High: 2 },
    EnvironmentVariableMutatorType: { Replace: 1, Append: 2, Prepend: 3 },
    FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
    FilePermission: { Readonly: 1 },
    TextDocumentChangeReason: { Undo: 1, Redo: 2 },
    NotebookCellKind: { Markup: 1, Code: 2 },
    NotebookControllerAffinity: { Default: 1, Preferred: 2 },
    NotebookCellStatusBarAlignment: { Left: 1, Right: 2 },
    NotebookEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 },
    CommentMode: { Editing: 0, Preview: 1 },
    CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
    CommentThreadState: { Unresolved: 0, Resolved: 1 },
    LanguageStatusSeverity: { Information: 0, Warning: 1, Error: 2 },
    ShellQuoting: { Escape: 1, Strong: 2, Weak: 3 },
    TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
    InlineCompletionTriggerKind: { Invoke: 0, Automatic: 1 },
    DocumentPasteTriggerKind: { Automatic: 0, PasteAs: 1 },
    DebugConsoleMode: { Separate: 0, MergeWithParent: 1 },
    ChatResultFeedbackKind: { Unhelpful: 0, Helpful: 1 },
    LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
    QuickInputButtonLocation: { Title: 1, Inline: 2, Input: 3 },
    SyntaxTokenType: { Other: 0, Comment: 1, String: 2, RegEx: 3 },
    CodeActionTriggerKind: { Invoke: 1, Automatic: 2 },
    QuickInputButtons: class {
      static get Back() {
        return backButton;
      }
    },
    LocationLink: class {
      constructor(targetUri, targetRange, targetSelectionRange, originSelectionRange) {
        this.targetUri = targetUri;
        this.targetRange = targetRange;
        this.targetSelectionRange = targetSelectionRange;
        this.originSelectionRange = originSelectionRange;
      }
    },
    FileDecoration: class {
      constructor(badge, tooltip, color) {
        this.badge = badge;
        this.tooltip = tooltip;
        this.color = color;
      }
    },
    DataTransferItem: class {
      constructor(value) {
        this.value = value;
      }
      asString() {
        return Promise.resolve(typeof this.value === 'string' ? this.value : JSON.stringify(this.value));
      }
      asFile() {
        return undefined;
      }
    },
    DataTransfer: class {
      constructor() {
        this._map = new Map();
      }
      get(mimeType) {
        return this._map.get(mimeType.toLowerCase());
      }
      set(mimeType, value) {
        this._map.set(mimeType.toLowerCase(), value);
      }
      forEach(callbackfn, thisArg) {
        this._map.forEach((item, mimeType) => callbackfn.call(thisArg, item, mimeType, this));
      }
      [Symbol.iterator]() {
        return this._map[Symbol.iterator]();
      }
    },
    EvaluatableExpression: class {
      constructor(range, expression) {
        this.range = range;
        this.expression = expression;
      }
    },
    InlineValueText: class {
      constructor(range, text) {
        this.range = range;
        this.text = text;
      }
    },
    InlineValueVariableLookup: class {
      constructor(range, variableName, caseSensitiveLookup) {
        this.range = range;
        this.variableName = variableName;
        this.caseSensitiveLookup = caseSensitiveLookup !== undefined ? caseSensitiveLookup : true;
      }
    },
    InlineValueEvaluatableExpression: class {
      constructor(range, expression) {
        this.range = range;
        this.expression = expression;
      }
    },
    LinkedEditingRanges: class {
      constructor(ranges, wordPattern) {
        this.ranges = ranges;
        this.wordPattern = wordPattern;
      }
    },
    InlineCompletionItem: class {
      constructor(insertText, range, command) {
        this.insertText = insertText;
        this.range = range;
        this.command = command;
      }
    },
    InlineCompletionList: class {
      constructor(items) {
        this.items = items;
      }
    },
    NotebookRange: class {
      constructor(start, end) {
        if (start > end) {
          this.start = end;
          this.end = start;
        } else {
          this.start = start;
          this.end = end;
        }
        this.isEmpty = this.start === this.end;
      }
      with(change) {
        const s = change.start !== undefined ? change.start : this.start;
        const e = change.end !== undefined ? change.end : this.end;
        if (s === this.start && e === this.end) return this;
        return new api.NotebookRange(s, e);
      }
    },
    NotebookCellOutputItem: class {
      constructor(data, mime) {
        this.data = data;
        this.mime = mime;
      }
      static text(value, mime) {
        const encoder = new TextEncoder();
        return new api.NotebookCellOutputItem(encoder.encode(value), mime || 'text/plain');
      }
      static json(value, mime) {
        const encoder = new TextEncoder();
        return new api.NotebookCellOutputItem(encoder.encode(JSON.stringify(value)), mime || 'application/json');
      }
      static stdout(value) {
        return api.NotebookCellOutputItem.text(value, 'application/vnd.code.notebook.stdout');
      }
      static stderr(value) {
        return api.NotebookCellOutputItem.text(value, 'application/vnd.code.notebook.stderr');
      }
      static error(value) {
        return api.NotebookCellOutputItem.json({ name: value.name, message: value.message, stack: value.stack }, 'application/vnd.code.notebook.error');
      }
    },
    NotebookCellOutput: class {
      constructor(items, metadata) {
        this.items = items;
        this.metadata = metadata;
      }
    },
    NotebookCellData: class {
      constructor(kind, value, languageId) {
        this.kind = kind;
        this.value = value;
        this.languageId = languageId;
      }
    },
    NotebookData: class {
      constructor(cells) {
        this.cells = cells;
      }
    },
    NotebookCellStatusBarItem: class {
      constructor(text, alignment) {
        this.text = text;
        this.alignment = alignment;
      }
    },
    DebugAdapterExecutable: class {
      constructor(command, args, options) {
        this.command = command;
        this.args = args || [];
        this.options = options;
      }
    },
    DebugAdapterServer: class {
      constructor(port, host) {
        this.port = port;
        this.host = host;
      }
    },
    DebugAdapterNamedPipeServer: class {
      constructor(path) {
        this.path = path;
      }
    },
    DebugAdapterInlineImplementation: class {
      constructor(implementation) {
        this.implementation = implementation;
      }
    },
    Breakpoint: class {
      constructor(enabled, condition, hitCondition, logMessage) {
        this.id = Math.random().toString(36).slice(2);
        this.enabled = enabled !== undefined ? enabled : true;
        this.condition = condition;
        this.hitCondition = hitCondition;
        this.logMessage = logMessage;
      }
    },
    SourceBreakpoint: class {
      constructor(location, enabled, condition, hitCondition, logMessage) {
        this.id = Math.random().toString(36).slice(2);
        this.location = location;
        this.enabled = enabled !== undefined ? enabled : true;
        this.condition = condition;
        this.hitCondition = hitCondition;
        this.logMessage = logMessage;
      }
    },
    FunctionBreakpoint: class {
      constructor(functionName, enabled, condition, hitCondition, logMessage) {
        this.id = Math.random().toString(36).slice(2);
        this.functionName = functionName;
        this.enabled = enabled !== undefined ? enabled : true;
        this.condition = condition;
        this.hitCondition = hitCondition;
        this.logMessage = logMessage;
      }
    },
    TabInputText: class {
      constructor(uri) {
        this.uri = uri;
      }
    },
    TabInputTextDiff: class {
      constructor(original, modified) {
        this.original = original;
        this.modified = modified;
      }
    },
    TabInputCustom: class {
      constructor(uri, viewType) {
        this.uri = uri;
        this.viewType = viewType;
      }
    },
    TabInputWebview: class {
      constructor(viewType) {
        this.viewType = viewType;
      }
    },
    TabInputNotebook: class {
      constructor(uri, notebookType) {
        this.uri = uri;
        this.notebookType = notebookType;
      }
    },
    TabInputNotebookDiff: class {
      constructor(original, modified, notebookType) {
        this.original = original;
        this.modified = modified;
        this.notebookType = notebookType;
      }
    },
    TabInputTerminal: class {
      constructor() {}
    },
    TestTag: class {
      constructor(id) {
        this.id = id;
      }
    },
    TestRunRequest: class {
      constructor(include, exclude, profile, continuous, preserveFocus) {
        this.include = include;
        this.exclude = exclude;
        this.profile = profile;
        this.continuous = continuous;
        this.preserveFocus = preserveFocus !== undefined ? preserveFocus : false;
      }
    },
    TestMessage: class {
      constructor(message) {
        this.message = message;
      }
      static diff(message, expected, actual) {
        const msg = new api.TestMessage(message);
        msg.expectedOutput = expected;
        msg.actualOutput = actual;
        return msg;
      }
    },
    TestCoverageCount: class {
      constructor(covered, total) {
        this.covered = covered;
        this.total = total;
      }
    },
    FileCoverage: class {
      constructor(uri, statementCoverage, branchCoverage, declarationCoverage, includesTests) {
        this.uri = uri;
        this.statementCoverage = statementCoverage;
        this.branchCoverage = branchCoverage;
        this.declarationCoverage = declarationCoverage;
        this.includesTests = includesTests;
      }
      static fromDetails(uri, details) {
        let sCov = 0, sTotal = 0, bCov = 0, bTotal = 0, dCov = 0, dTotal = 0;
        for (const d of details) {
          if (d instanceof api.StatementCoverage) {
            sTotal++;
            if (d.executed) sCov++;
            for (const b of d.branches || []) {
              bTotal++;
              if (b.executed) bCov++;
            }
          } else if (d instanceof api.DeclarationCoverage) {
            dTotal++;
            if (d.executed) dCov++;
          }
        }
        return new api.FileCoverage(uri,
          new api.TestCoverageCount(sCov, sTotal),
          bTotal > 0 ? new api.TestCoverageCount(bCov, bTotal) : undefined,
          dTotal > 0 ? new api.TestCoverageCount(dCov, dTotal) : undefined
        );
      }
    },
    StatementCoverage: class {
      constructor(executed, location, branches) {
        this.executed = executed;
        this.location = location;
        this.branches = branches || [];
      }
    },
    BranchCoverage: class {
      constructor(executed, location, label) {
        this.executed = executed;
        this.location = location;
        this.label = label;
      }
    },
    DeclarationCoverage: class {
      constructor(name, executed, location) {
        this.name = name;
        this.executed = executed;
        this.location = location;
      }
    },
    ChatResponseMarkdownPart: class {
      constructor(value) {
        this.value = typeof value === 'string' ? new api.MarkdownString(value) : value;
      }
    },
    ChatResponseFileTreePart: class {
      constructor(value, baseUri) {
        this.value = value;
        this.baseUri = baseUri;
      }
    },
    ChatResponseAnchorPart: class {
      constructor(value, title) {
        this.value = value;
        this.title = title;
      }
    },
    ChatResponseProgressPart: class {
      constructor(value) {
        this.value = value;
      }
    },
    ChatResponseReferencePart: class {
      constructor(value, iconPath) {
        this.value = value;
        this.iconPath = iconPath;
      }
    },
    ChatResponseCommandButtonPart: class {
      constructor(value) {
        this.value = value;
      }
    },
    LanguageModelChatMessage: class {
      constructor(role, content, name) {
        this.role = role;
        this.content = typeof content === 'string' ? [new api.LanguageModelTextPart(content)] : content;
        this.name = name;
      }
      static User(content, name) {
        return new api.LanguageModelChatMessage(1, content, name);
      }
      static Assistant(content, name) {
        return new api.LanguageModelChatMessage(2, content, name);
      }
    },
    LanguageModelTextPart: class {
      constructor(value) {
        this.value = value;
      }
    },
    LanguageModelToolCallPart: class {
      constructor(callId, name, input) {
        this.callId = callId;
        this.name = name;
        this.input = input;
      }
    },
    LanguageModelToolResultPart: class {
      constructor(callId, content) {
        this.callId = callId;
        this.content = content;
      }
    },
    LanguageModelError: class extends Error {
      constructor(message) {
        super(message);
        this.code = 'Unknown';
      }
      static NoPermissions(message) {
        const err = new api.LanguageModelError(message);
        err.code = 'NoPermissions';
        return err;
      }
      static Blocked(message) {
        const err = new api.LanguageModelError(message);
        err.code = 'Blocked';
        return err;
      }
      static NotFound(message) {
        const err = new api.LanguageModelError(message);
        err.code = 'NotFound';
        return err;
      }
    },
    LanguageModelPromptTsxPart: class {
      constructor(value) {
        this.value = value;
      }
    },
    languages,
    commands,
    workspace,
    window,
    extensions,
    env,
    tasks,
    debug,
    notebooks,
    scm,
    comments,
    authentication,
    tests,
    version: '1.110.0',
    l10n: {
      t: (message, ...args) => {
        let str = typeof message === 'string' ? message : message.message || '';
        if (args.length > 0) {
          if (typeof args[0] === 'object' && !Array.isArray(args[0])) {
            for (const [key, val] of Object.entries(args[0])) {
              str = str.replace(new RegExp(`\\{${key}\\}`, 'g'), String(val));
            }
          } else {
            for (let i = 0; i < args.length; i++) {
              str = str.replace(new RegExp(`\\{${i}\\}`, 'g'), String(args[i]));
            }
          }
        }
        return str;
      },
      bundle: undefined,
      uri: undefined,
    },
    chat: {
      createChatParticipant: (id, handler) => {
        const feedbackEmitter = new VscEventEmitter();
        const participant = {
          id,
          iconPath: undefined,
          requestHandler: handler,
          followupProvider: undefined,
          onDidReceiveFeedback: feedbackEmitter.event,
          dispose() { feedbackEmitter.dispose(); },
        };
        host.emit('event', { type: 'registerChatParticipant', id });
        return participant;
      },
      registerChatOutputRenderer: (mimeType, renderer) => noopDisposable,
      registerChatSessionItemProvider: (id, provider) => noopDisposable,
    },
    lm: {
      selectChatModels: (selector) => Promise.resolve([]),
      registerChatModelProvider: () => noopDisposable,
      get languageModels() { return []; },
      onDidChangeChatModels: noopEvent,
      registerTool: (name, tool) => {
        host.emit('event', { type: 'registerLanguageModelTool', name });
        return noopDisposable;
      },
      get tools() { return []; },
    },
  };

  window.tabGroups = createTabGroups(host, api);
  require('./vscode-compat.cjs').install(api, host);
  // Missing capabilities must be observable. In particular a synthetic
  // "then" stalls Promise resolution and "__esModule" changes Bun imports.
  return api;
}

hostInstance = new ExtensionHost();
const _vscodeShim = createVscodeShim();
const monacoKindByVscodeId = new Map(Object.entries(_vscodeShim.CompletionItemKind)
  .map(([name, id]) => [id, monacoCompletionKinds.indexOf(name)]));
globalThis.__sidex_vscode_shim__ = _vscodeShim;
require('./bun-vscode-shim.cjs').initializeBunVscodeShim(process.env.SIDEX_BUN_SHIM_DIR, _vscodeShim);


if (process.env.SIDEX_EXTENSION_HOST === 'true' && process.send) {
  const startupStarted = Date.now();
  log('[Startup] service=extension-worker state=starting elapsed_ms=0');
  const host = hostInstance;
  // The supervisor's stderr pipe can disappear before orphan cleanup runs.
  process.stderr.on('error', () => {});
  host.initialize();

  let initData = null;
  try {
    if (process.env.SIDEX_INIT_DATA_FILE) {
      const raw = require('fs').readFileSync(process.env.SIDEX_INIT_DATA_FILE, 'utf8');
      initData = JSON.parse(raw);
      try { require('fs').unlinkSync(process.env.SIDEX_INIT_DATA_FILE); } catch {}
    } else if (process.env.SIDEX_INIT_DATA) {
      initData = JSON.parse(process.env.SIDEX_INIT_DATA);
    }
  } catch (e) {
    log(`failed to parse init data: ${e.message}`);
  }

  const initialActivations = [];
  if (initData && initData.extensions) {
    const skipPrefixes = [
      'anysphere.cursor',
      'cursor.',
      'GitHub.copilot',
      'sswg.swift-lang',
      'vscode.github-authentication',
      'vscode.microsoft-authentication',
    ];
    for (const ext of initData.extensions) {
      const extPath = uriPathToFsPath(ext.extensionLocation?.path || ext.location?.path);
      if (!extPath) continue;
      try {
        const manifest = host._readManifest(extPath);
        const expectedId = ext.identifier?.id;
        const expected = ext.packageJson ?? ext.packageJSON;
        if ((expectedId && expectedId.toLowerCase() !== manifest.id.toLowerCase()) ||
            (expected?.version && expected.version !== manifest.version) ||
            (process.env.SIDEX_SESSION_ID && (!expectedId || !expected?.version ||
              (expected.main || expected.browser) !== manifest.main))) {
          throw new Error('Installed manifest no longer matches the enabled profile catalog');
        }
        if (skipPrefixes.some(p => manifest.id.startsWith(p))) continue;
        host._registerExtension(manifest, extPath);
        const activationEvents = manifest.activationEvents || [];
        if (
          activationEvents.includes('*') ||
          activationEvents.length === 0
        ) {
          initialActivations.push(manifest.id);
        }
      } catch (e) {
        log(`load extension failed ${extPath}: ${e.message}`);
      }
    }
  }
  host._catalogLocked = true;

  let initialActivationsScheduled = false;
  const scheduleInitialActivations = () => {
    if (initialActivationsScheduled) return;
    initialActivationsScheduled = true;
    for (const id of initialActivations) host._activateFromEvent(id, true);
  };
  const startupFallback = setTimeout(scheduleInitialActivations, 2000);
  startupFallback.unref?.();

  setTimeout(() => {
    if (!host._initialEditorsReceived) {
      host._pendingStartupFinished = true;
      setTimeout(() => {
        if (host._pendingStartupFinished) {
          host._pendingStartupFinished = false;
          host._checkActivationEvents('onStartupFinished');
        }
      }, 2000);
      return;
    }
    host._checkActivationEvents('onStartupFinished');
  }, 500);

  host.on('event', (event) => {
    if (process.send) {
      process.send({ type: 'sidex:host-event', event });
    }
  });

  const supervisorWatch = require('./supervisor-watch.cjs').createSupervisorWatch();
  let heartbeatOverdue = false;
  process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'sidex:supervisor-heartbeat') {
      heartbeatOverdue = false;
      supervisorWatch.heartbeat();
      return;
    }
    if (msg.type === 'sidex:supervisor-shutdown') { void shutdown('supervisor requested shutdown'); return; }
    const send = reply => { if (reply && process.connected && process.send) process.send({ type: 'sidex:host-reply', reply }); };
    const fail = () => {
      log('[SideX-JS] host request failed');
      if (msg.id != null) send({ id: msg.id, error: 'extension host request failed' });
    };
    try {
      host.emit('inbound', msg);
      const reply = host.handleMessage(msg);
      if (reply && typeof reply.then === 'function') reply.then(send, fail);
      else send(reply);
      if (msg.type === 'getExtensionState') scheduleInitialActivations();
    } catch { fail(); }
  });

  // Windows may not deliver disconnect promptly when the supervisor is
  // terminated by TerminateProcess. Check the actual parent as a backstop.
  let shuttingDown = false;
  const shutdown = async reason => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(parentWatch);
    log(`[SideX-JS] extension host shutdown: ${reason}`);
    try { await host.shutdown(); }
    finally {
      try { require('./bun-vscode-shim.cjs').cleanupBunVscodeShim(process.env.SIDEX_BUN_SHIM_DIR); }
      finally { process.exit(0); }
    }
  };
  const parentPid = Number(process.env.SIDEX_SUPERVISOR_PID);
  const parentWatch = setInterval(() => {
    // A synchronous extension can block this event loop for seconds. The
    // overdue timer may run before IPC drains the queued heartbeats.
    if (supervisorWatch.expired()) {
      if (heartbeatOverdue) { shutdown('supervisor heartbeat expired'); return; }
      heartbeatOverdue = true;
    }
    if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return;
    try { process.kill(parentPid, 0); }
    catch (error) {
      if (error?.code === 'ESRCH') shutdown('supervisor exited');
    }
  }, 250);
  parentWatch.unref?.();
  process.once('disconnect', () => shutdown('IPC disconnected'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  process.send({ type: 'VSCODE_EXTHOST_IPC_READY' });
  log(`[Startup] service=extension-worker state=ready elapsed_ms=${Math.max(0, Date.now() - startupStarted)}`);
  log('extension host process running in IPC mode');
} else {
  module.exports = hostInstance;
}
