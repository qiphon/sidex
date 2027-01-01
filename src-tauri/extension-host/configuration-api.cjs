'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { isDeepStrictEqual } = require('node:util');

const levels = ['defaultValue', 'globalValue', 'workspaceValue', 'workspaceFolderValue'];
const overrides = levels.map(key => key.replace('Value', 'LanguageValue'));
const first = (...values) => values.find(value => value !== undefined);
const own = (obj, key) => obj && Object.hasOwn(obj, key) ? obj[key] : undefined;

function effective(entry, fields) {
  return first(entry?.value, ...fields.map(k => entry?.[k]).reverse());
}

function changedKeys(before, after) {
  const changed = new Set();
  function compare(a = {}, b = {}) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!isDeepStrictEqual(own(a, key), own(b, key))) changed.add(key);
    }
  }
  compare(before.defaults, after.defaults);
  for (const folder of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(folder), b = after.get(folder);
    compare(a?.settings, b?.settings);
    for (const id of new Set([...Object.keys(a?.languages ?? {}), ...Object.keys(b?.languages ?? {})])) {
      compare(own(a?.languages, id), own(b?.languages, id));
    }
  }
  return [...changed];
}

exports.create = function create(host, { containingFolder, bundledTsdk, isTelemetrySetting }) {
  // Formatters can read their configuration after an await or via a cached
  // WorkspaceConfiguration. Keep request overrides out of workspace snapshots.
  const formatting = new AsyncLocalStorage();
  const snapshots = new Map();
  function snapshot() {
    const id = host._contextStorage.windowId;
    if (!snapshots.has(id)) {
      snapshots.set(id, { scopes: Object.assign(new Map(), { defaults: {} }), supportsUpdate: false });
    }
    return snapshots.get(id);
  }
  const copy = scopes => Object.assign(structuredClone(scopes), { defaults: scopes.defaults });

  function context(scope, state, request) {
    const uri = scope?.uri ?? (scope?.scheme ? scope : undefined);
    const folder = containingFolder(uri ?? scope)?.folder;
    const local = state.get(folder) ?? state.get(undefined);
    const languageId = scope?.languageId;
    const language = own(local?.languages, languageId);
    const settings = local?.settings;
    const temporary = request && (!languageId || request.languageId === languageId)
      && (!uri || uri.toString() === request.uri || (folder && folder === request.folder))
      ? request.scopedSettings : undefined;

    function lookup(key) {
      if (isTelemetrySetting(key)) return host._configuration.get(key);
      return first(own(temporary, key), effective(own(language, key), overrides),
        effective(own(settings, key), levels), own(state.defaults, key), host._configuration.get(key),
        key === 'typescript.tsdk' ? bundledTsdk : undefined);
    }

    function value(key) {
      const direct = lookup(key);
      if (direct !== undefined) return structuredClone(direct);
      // Keep object-valued settings (including keys containing dots) intact.
      for (let i = key.lastIndexOf('.'); i > 0; i = key.lastIndexOf('.', i - 1)) {
        const parent = lookup(key.slice(0, i));
        if (parent !== undefined) {
          return structuredClone(key.slice(i + 1).split('.').reduce(own, parent));
        }
      }
      const prefix = key ? key + '.' : '';
      const section = Object.create(null);
      const keys = new Set([...host._configuration.keys(), ...Object.keys(state.defaults), ...Object.keys(settings ?? {}),
        ...Object.keys(language ?? {}), ...Object.keys(temporary ?? {})]);
      for (const name of keys) {
        if (!name.startsWith(prefix)) continue;
        const entry = lookup(name);
        if (entry === undefined) continue;
        const parts = name.slice(prefix.length).split('.');
        const leaf = parts.pop();
        if (parts.some((_, i) => keys.has(prefix + parts.slice(0, i + 1).join('.')))) continue;
        let obj = section;
        for (const part of parts) obj = obj[part] ??= Object.create(null);
        obj[leaf] = entry;
      }
      return Object.keys(section).length ? structuredClone(section) : undefined;
    }

    function inspect(key) {
      const base = own(settings, key);
      const lang = own(language, key);
      const languageIds = Object.keys(local?.languages ?? {}).filter(id => own(local.languages[id], key));
      const defaults = first(own(state.defaults, key), host._configuration.get(key));
      if (!base && !languageIds.length && defaults === undefined && key !== 'typescript.tsdk' && value(key) === undefined) return;
      const meta = { key, languageIds };
      for (const field of levels) meta[field] = base?.[field];
      for (const field of overrides) meta[field] = lang?.[field];
      if (meta.defaultValue === undefined) meta.defaultValue = defaults;
      if (key === 'typescript.tsdk' && !base) meta.globalValue = bundledTsdk;
      if (isTelemetrySetting(key)) meta.globalValue = defaults;
      return structuredClone(meta);
    }
    return { value, inspect, folder, uri, languageId };
  }

  function publish(view, next) {
    const previous = view.scopes;
    const changed = changedKeys(previous, next);
    view.scopes = next;
    if (!changed.length) return;
    host._onConfigChangeEvent.fire({
      affectsConfiguration(section, scope) {
        if (!changed.some(k => !section || k === section || k.startsWith(section + '.') || section.startsWith(k + '.'))) return false;
        if (scope === undefined) return true;
        return !isDeepStrictEqual(context(scope, previous).value(section), context(scope, next).value(section));
      },
    });
  }

  function accept(params) {
    const view = snapshot();
    const { scopes } = view;
    if (params?.supportsConfigurationUpdate !== undefined) view.supportsUpdate = params.supportsConfigurationUpdate;
    const clean = obj => Object.fromEntries(Object.entries(obj ?? {}).filter(([key]) => !isTelemetrySetting(key)));
    const next = Array.isArray(params?.scopes)
      ? new Map(params.scopes.map(({ folder, settings, languages }) => [folder, {
        settings: clean(settings),
        languages: Object.fromEntries(Object.entries(languages ?? {}).map(([id, entries]) => [id, clean(entries)])),
      }])) : copy(scopes);
    next.defaults = params?.defaults ? clean(params.defaults) : scopes.defaults;
    if (params?.settings) {
      if (!next.has(undefined)) next.set(undefined, { settings: {}, languages: {} });
      for (const current of next.values()) {
        for (const [key, value] of Object.entries(clean(params.settings))) {
          Object.defineProperty(current.settings, key, { value: { value, globalValue: value }, enumerable: true, configurable: true, writable: true });
        }
      }
    }
    publish(view, next);
  }

  async function update(scope, key, value, target, overrideInLanguage) {
    if (isTelemetrySetting(key)) return;
    const view = snapshot();
    const { scopes, supportsUpdate } = view;
    const { folder, uri, languageId } = context(scope, scopes);
    if (typeof target === 'boolean') target = target ? 1 : 2;
    if (target === 3 && !folder) throw new Error('A workspace folder is required for this configuration target.');
    if (supportsUpdate) {
      const reply = await host._requestWorkbench('updateConfiguration', {
        windowId: host._contextStorage.windowId, key, value, target, resource: uri?.toString(), languageId, overrideInLanguage,
      });
      if (reply !== true) throw new Error(reply?.error || 'Saving this configuration failed.');
      return;
    }
    // Standalone hosts without a workbench still support in-memory updates.
    const next = copy(scopes);
    if (!next.has(undefined)) next.set(undefined, { settings: {}, languages: {} });
    if (target === 3 && !next.has(folder)) next.set(folder, structuredClone(next.get(undefined)));
    const language = overrideInLanguage && languageId;
    const field = (language ? overrides : levels)[target ?? 2];
    for (const [id, current] of next) {
      if (target === 3 && folder !== id) continue;
      let entries = current.settings;
      if (language) {
        if (!Object.hasOwn(current.languages, language)) current.languages = { ...current.languages, [language]: {} };
        entries = current.languages[language];
      }
      const entry = { ...own(entries, key), [field]: structuredClone(value) };
      delete entry.value;
      if (effective(entry, language ? overrides : levels) === undefined) delete entries[key];
      else Object.defineProperty(entries, key, { value: entry, enumerable: true, configurable: true, writable: true });
    }
    publish(view, next);
  }

  function getConfiguration(section, scope) {
    const full = key => section && key ? section + '.' + key : section || key || '';
    const current = () => context(scope, snapshot().scopes, formatting.getStore());
    const read = key => current().value(full(key));
    const api = {
      get(key, fallback) { return first(read(key), fallback); },
      has(key) { return read(key) !== undefined; },
      inspect(key) { return current().inspect(full(key)); },
      update(key, value, target, overrideInLanguage) { return update(scope, full(key), value, target, overrideInLanguage); },
      toJSON() { return read() ?? {}; },
    };
    return new Proxy(api, {
      get(obj, key) { return key in obj || typeof key !== 'string' ? obj[key] : read(key); },
      ownKeys() { return Object.keys(api.toJSON()); },
      getOwnPropertyDescriptor(obj, key) {
        if (typeof key === 'string' && read(key) !== undefined) return { configurable: true, enumerable: true, value: read(key) };
        return Reflect.getOwnPropertyDescriptor(obj, key);
      },
      has(obj, key) { return key in obj || (typeof key === 'string' && api.has(key)); },
      set() { return false; },
    });
  }

  return { accept, getConfiguration, forget: windowId => snapshots.delete(windowId), runWithSettings: (params, uri, run) => formatting.run({
    uri: params.uri, languageId: params.languageId, scopedSettings: params.scopedSettings, folder: containingFolder(uri)?.folder,
  }, run) };
};
