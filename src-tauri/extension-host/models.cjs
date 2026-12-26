'use strict';

// These callbacks live in the extension process. Keep the provider's
// activation scope when another extension calls it, including across awaits.
function createExtensionServices(host, api, request) {
  const idleToken = { isCancellationRequested: false, onCancellationRequested: () => new api.Disposable() };
  const changed = new api.EventEmitter();
  const sessions = new api.EventEmitter();
  const providers = new Map(), models = new Map(), tools = new Map(), mcp = new Map();

  function register(map, id, provider, onDispose) {
    if (!id || map.has(id)) throw new Error('Invalid or duplicate provider: ' + id);
    const owner = host._currentActivatingExtension;
    const record = {
      owner, provider, id,
      call(method, ...args) {
        if (map.get(id) !== this) throw new Error('Provider disposed: ' + id);
        return host._activationContext.run(owner, () => provider[method](...args));
      },
    };
    const disposable = new api.Disposable(() => {
      owner?.registrations.delete(disposable);
      record.subscription?.dispose();
      map.delete(id);
      onDispose?.();
    });
    record.disposable = disposable;
    owner?.registrations.add(disposable);
    map.set(id, record);
    return record;
  }

  function contributions(key) {
    const result = [];
    for (const ext of host._extensions.values()) {
      if (!host._canRun(ext)) continue;
      const entries = ext.manifest.contributes[key];
      if (Array.isArray(entries)) result.push(...entries);
    }
    return result;
  }

  function check(token) {
    if (token.isCancellationRequested) throw new api.CancellationError();
  }

  async function resolveAuth(providerId) {
    if (!providers.has(providerId)) await host._checkActivationEvents('onAuthenticationRequest:' + providerId);
    return providers.get(providerId);
  }

  const authentication = {
    async getAccounts(providerId) {
      const record = await resolveAuth(providerId);
      const accounts = record
        ? (await record.call('getSessions', undefined, {})).map(session => session.account)
        : await request('getAuthenticationAccounts', { providerId });
      // Never expose session IDs or tokens through the accounts-only API.
      const distinct = new Map();
      for (const { id, label } of accounts) distinct.set(id, { id, label });
      return [...distinct.values()];
    },
    async getSession(providerId, scopes, options = {}) {
      const record = await resolveAuth(providerId);
      if (!record) return undefined;
      const opts = { account: options.account, authorizationServer: options.authorizationServer };
      const matching = await record.call('getSessions', scopes, opts);
      const existing = matching.find(session => !opts.account || opts.account.id === session.account.id);
      if (!existing && !options.createIfNone && !options.forceNewSession) return undefined;
      const caller = host._currentActivatingExtension;
      if (record.owner && caller !== record.owner) {
        if (options.silent || !await request('confirmExtensionAccess', {
          extensionId: caller?.id, message: 'Allow access to an account from ' + record.label + '?',
        })) return undefined;
      }
      if (existing && !options.forceNewSession) return existing;
      if (options.silent) return undefined;
      return record.call('createSession', scopes, opts);
    },
    registerAuthenticationProvider(id, label, provider) {
      const record = register(providers, id, provider);
      record.label = label;
      record.subscription = provider.onDidChangeSessions?.(() => sessions.fire({ provider: { id, label } }));
      return record.disposable;
    },
    onDidChangeSessions: sessions.event,
  };

  function chatModel(record, model) {
    return {
      id: model.id, name: model.name, vendor: record.id, family: model.family,
      version: model.version, maxInputTokens: model.maxInputTokens,
      async countTokens(value, token = idleToken) {
        check(token);
        return record.call('provideTokenCount', model, value, token);
      },
      async sendRequest(messages, options = {}, token = idleToken) {
        check(token);
        const caller = host._currentActivatingExtension;
        if (record.owner && record.owner !== caller && !await request('confirmExtensionAccess', {
          extensionId: caller?.id, message: 'Send this request to ' + record.id + ' (' + model.name + ')?',
          detail: options.justification,
        })) throw api.LanguageModelError.NoPermissions();
        check(token);

        const parts = [];
        let ended = false, failure;
        const wake = new Set();
        const notify = () => { for (const ready of wake) ready(); wake.clear(); };
        function finish(error) {
          if (ended) return;
          ended = true;
          failure = error;
          subscription?.dispose();
          notify();
        }
        const subscription = token.onCancellationRequested(() => finish(new api.CancellationError()));
        const progress = { report(part) { if (!ended) { parts.push(part); notify(); } } };
        const opts = { tools: options.tools, modelOptions: options.modelOptions, toolMode: options.toolMode ?? api.LanguageModelChatToolMode.Auto };
        Promise.resolve().then(() => record.call('provideLanguageModelChatResponse', model, messages, opts, progress, token))
          .then(() => finish(), finish);
        async function* stream(textOnly) {
          let index = 0;
          while (true) {
            while (index < parts.length) {
              const part = parts[index++];
              if (!textOnly) yield part;
              else if (part instanceof api.LanguageModelTextPart) yield part.value;
            }
            if (failure) throw failure;
            if (ended) return;
            await new Promise(resolve => wake.add(resolve));
          }
        }
        return { stream: stream(false), text: stream(true) };
      },
    };
  }

  const lm = {
    onDidChangeChatModels: changed.event,
    registerLanguageModelChatProvider(vendor, provider) {
      const record = register(models, vendor, provider, () => changed.fire());
      record.subscription = provider.onDidChangeLanguageModelChatInformation?.(() => changed.fire());
      changed.fire();
      return record.disposable;
    },
    async selectChatModels(selector = {}) {
      const vendors = selector.vendor ? [selector.vendor] : contributions('languageModelChatProviders').map(p => p.vendor);
      await Promise.all(vendors.filter(v => !models.has(v)).map(v => host._checkActivationEvents('onLanguageModelChatProvider:' + v)));
      const result = [];
      for (const record of models.values()) {
        if (selector.vendor && selector.vendor !== record.id) continue;
        const choices = await record.call('provideLanguageModelChatInformation', { silent: true }, idleToken);
        for (const model of choices || []) {
          if (['id', 'family', 'version'].every(k => selector[k] === undefined || selector[k] === model[k])) {
            result.push(chatModel(record, model));
          }
        }
      }
      return result;
    },
    registerTool(name, tool) {
      return register(tools, name, tool).disposable;
    },
    get tools() {
      const descriptions = new Map(contributions('languageModelTools').map(tool => [tool.name, tool]));
      for (const [id, record] of tools) if (!descriptions.has(id)) descriptions.set(id, record.provider);
      return [...descriptions].map(([name, tool]) => ({
        name, description: tool.modelDescription ?? tool.description ?? '', inputSchema: tool.inputSchema, tags: tool.tags || [],
      }));
    },
    async invokeTool(name, options, token = idleToken) {
      check(token);
      if (!tools.has(name)) await host._checkActivationEvents('onLanguageModelTool:' + name);
      const record = tools.get(name);
      if (!record) throw api.LanguageModelError.NotFound('Unknown tool: ' + name);
      const prepared = record.provider.prepareInvocation
        ? await record.call('prepareInvocation', { input: options.input }, token) : undefined;
      check(token);
      const confirm = prepared?.confirmationMessages;
      if (confirm && !await request('confirmExtensionAccess', {
        extensionId: record.owner?.id, message: confirm.title, detail: confirm.message?.value ?? confirm.message,
      })) throw new api.CancellationError();
      check(token);
      return (await record.call('invoke', options, token)) ?? new api.LanguageModelToolResult([]);
    },
    registerMcpServerDefinitionProvider(id, provider) {
      const record = register(mcp, id, provider, () => publish([]));
      let revision = 0;
      function publish(entries) {
        record.entries = entries;
        // Only discovery metadata goes to the UI. Headers and environment
        // variables can include credentials, even before resolution.
        const servers = entries.map(server => ({ label: server.label, transport: server.uri ? 'http' : 'stdio', version: server.version }));
        host.emit('event', { type: 'mcpDefinitions', providerId: id, servers });
      }
      async function refresh() {
        const current = ++revision;
        try {
          const entries = await record.call('provideMcpServerDefinitions', idleToken);
          if (mcp.get(id) === record && current === revision) publish(entries || []);
        } catch {
          if (mcp.get(id) === record && current === revision) publish([]);
        }
      }
      record.refresh = refresh;
      record.subscription = provider.onDidChangeMcpServerDefinitions?.(refresh);
      refresh();
      return record.disposable;
    },
  };
  host._discoverMcpServers = async () => {
    await Promise.all([...mcp.values()].map(record => record.refresh()));
    for (const provider of contributions('mcpServerDefinitionProviders')) {
      if (!mcp.has(provider.id)) await host._checkActivationEvents('onMcpServerDefinitionProvider:' + provider.id);
    }
  };
  lm.registerChatModelProvider = lm.registerLanguageModelChatProvider;
  return { lm, authentication };
}

module.exports = { createExtensionServices };
