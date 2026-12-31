import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Load actual extension entry points in an isolated process, including the
// private vscode package and the same message dispatcher used by the worker.
function runHost(script) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const host = require('./src-tauri/extension-host/host.cjs');
      const vs = require('vscode');
      const send = (type, params) => host.handleMessage({ id: 1, type, params });
      const start = extensionId => send('activateExtension', { extensionId, startup: true });
      const load = (name, code, extra = {}) => {
        const extensionPath = fs.mkdtempSync(path.join(process.env.SIDEX_BUN_SHIM_DIR, 'plugin-'));
        const manifest = { publisher: 'Fixture', name, main: code ? 'index.cjs' : undefined, ...extra };
        fs.writeFileSync(path.join(extensionPath, 'package.json'), JSON.stringify(manifest));
        if (code) fs.writeFileSync(path.join(extensionPath, manifest.main), code);
        const reply = send('loadExtension', { extensionPath });
        assert.equal(reply.error, undefined);
        return vs.extensions.getExtension(reply.result.extensionId);
      };
      const tick = () => new Promise(resolve => setImmediate(resolve));
      const watchdog = setTimeout(() => { console.error('activation deadlocked'); process.exit(1); }, 3000);
      try {
        ${script}
        await host.shutdown();
        console.log('ok');
      } catch (error) {
        console.error(error);
        process.exitCode = 1;
      } finally { clearTimeout(watchdog); }
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 4500 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString()).toContain('ok');
  } finally { cleanupBunVscodeShim(shim.root); }
}

test('disabled extension telemetry never invokes a sender, including on disposal', () => {
  runHost(`
    const calls = [];
    const logger = vs.env.createTelemetryLogger({
      sendEventData: () => calls.push('usage'),
      sendErrorData: () => calls.push('error'),
      flush: () => calls.push('flush'),
    });
    assert.equal(vs.env.isTelemetryEnabled, false);
    assert.equal(logger.isUsageEnabled, false);
    assert.equal(logger.isErrorsEnabled, false);
    const subscription = logger.onDidChangeEnableStates(() => calls.push('changed'));
    logger.logUsage('open', { file: 'private.txt' });
    logger.logError('failure');
    logger.logError(new Error('private'));
    subscription.dispose();
    logger.dispose();
    logger.logUsage('after-dispose');
    assert.deepEqual(calls, []);
  `);
});

test('extension configuration cannot opt in to telemetry through imported, scoped or updated settings', () => {
  runHost(`
    const disabled = { telemetryLevel: 'off', enableTelemetry: false, enableCrashReporter: false };
    const config = vs.workspace.getConfiguration('telemetry');
    const root = vs.workspace.getConfiguration();
    assert.equal(config.get('telemetryLevel', 'all'), 'off');
    send('setConfiguration', {
      settings: { telemetry: { enableTelemetry: true }, 'telemetry.telemetryLevel': 'all' },
      scopes: [{ settings: { 'telemetry.enableCrashReporter': { value: true, globalValue: true } } }]
    });
    await config.update('enableTelemetry', true, true);
    assert.deepEqual({ ...root.get('telemetry') }, disabled);
    assert.deepEqual(config.toJSON(), disabled);
    assert.equal(root.get('telemetry.telemetryLevel'), 'off');
    assert.equal(config.inspect('enableCrashReporter').globalValue, false);
    assert.equal(config.enableTelemetry, false);
    assert.deepEqual(vs.env.telemetryConfiguration, { isUsageEnabled: false, isErrorsEnabled: false, isCrashEnabled: false });
  `);
});

test('language servers can request whole configuration sections including defaults and scoped overrides', () => {
  runHost(`
    load('styles', null, { contributes: { configuration: [{ properties: {
      'cssVariables.lookupFiles': { default: ['**/*.css'] },
      'cssVariables.blacklistFolders': { default: ['**/node_modules'] },
      'cssVariables.trace.server': { default: 'off' },
      'cssVariablesExtra.unrelated': { default: true },
    } }] } });
    const root = path.resolve('project');
    send('initialize', { workspaceFolders: [root] });
    send('setConfiguration', { scopes: [
      { settings: {} },
      { folder: root, settings: { 'cssVariables.lookupFiles': { value: ['**/*.scss'] } } },
    ] });
    // vscode-languageclient's workspace/configuration request reads the parent,
    // then converts undefined to null when crossing the JSON-RPC boundary.
    const config = vs.workspace.getConfiguration();
    const section = JSON.parse(JSON.stringify(config.get('cssVariables') ?? null));
    assert.deepEqual(section, { lookupFiles: ['**/*.css'], blacklistFolders: ['**/node_modules'], trace: { server: 'off' } });
    assert.equal(config.has('cssVariables'), true);
    assert.equal(config.get('missing', 'fallback'), 'fallback');
    assert.deepEqual(vs.workspace.getConfiguration('cssVariables').get('trace').server, 'off');
    const local = vs.workspace.getConfiguration(undefined, vs.Uri.file(path.join(root, 'app.css')));
    assert.deepEqual(local.get('cssVariables').lookupFiles, ['**/*.scss']);
    assert.deepEqual(local.get('cssVariables.lookupFiles'), ['**/*.scss']);
    assert.deepEqual(local.get('cssVariables').blacklistFolders, ['**/node_modules']);
  `);
});

test('parallel consumers and a command await one shared ESM dependency before executing any entry point', () => {
  runHost(`
    globalThis.order = [];
    const shared = load('Shared', 'export async function activate() { await Bun.sleep(15); order.push("shared"); return { version: 7 }; }',
      { main: 'index.mjs', activationEvents: ['onLanguage:other'] });
    const middle = load('middle', 'const ext = require("vscode").extensions.getExtension("FIXTURE.shared"); order.push("middle"); exports.activate = () => ext.exports;',
      { extensionDependencies: ['fixture.SHARED'] });
    const consumer = load('Consumer', 'const vs = require("vscode"); order.push("consumer"); exports.activate = c => { const api = vs.extensions.getExtension("fixture.middle").exports; c.subscriptions.push(vs.commands.registerCommand("test.getVersion", () => api.version)); return api; };',
      { extensionDependencies: ['Fixture.middle', 'fixture.Shared'], contributes: { commands: [{ command: 'test.getVersion' }] } });
    const [result, a, b] = await Promise.all([send('executeCommand', {command: 'test.getVersion'}), middle.activate(), consumer.activate()]);
    assert.deepEqual(order, ['shared', 'middle', 'consumer']);
    assert.equal(result.result, 7);
    assert.equal(shared.exports, a);
    assert.equal(a, b);
  `);
});

test('dependency failures block module side effects, propagate to command callers and recover on install or reload', () => {
  runHost(`
    const consumer = load('user', 'globalThis.entered = true; exports.activate = () => "ready";',
      { extensionDependencies: ['fixture.missing'], contributes: { commands: [{ command: 'test.missing' }] } });
    const first = await send('executeCommand', {command: 'test.missing'});
    assert.match(first.error, /fixture\.user.*fixture\.missing/i);
    assert.equal(consumer.isActive, false);
    assert.equal(globalThis.entered, undefined);
    const bad = load('missing', 'exports.activate = () => { throw new Error("failed to initialize"); };');
    await assert.rejects(consumer.activate(), /fixture\.missing.*failed to initialize/i);
    assert.equal(bad.isActive, false);
    assert.equal(globalThis.entered, undefined);
    load('missing', 'exports.activate = () => true;');
    assert.equal(await consumer.activate(), 'ready');
    assert.equal(vs.extensions.getExtension('fixture.missing').isActive, true);
  `);
});

for (const [main, prefix] of [['index.cjs', 'exports.activate = '], ['index.mjs', 'export const activate = ']]) {
  test('repairing a failed dependency in place reloads its ' + main + ' entry', () => {
    runHost(`
      const consumer = load('consumer', 'exports.activate = () => require("vscode").extensions.getExtension("fixture.dep").exports;',
        { extensionDependencies: ['fixture.dep'] });
      const dep = load('dep', '${prefix}() => { throw new Error("failed entry"); };', { main: '${main}' });
      await assert.rejects(consumer.activate(), /failed entry/);
      fs.writeFileSync(path.join(dep.extensionPath, '${main}'), '${prefix}() => "fixed";');
      // A failed activation stays failed until the extension is reloaded.
      await assert.rejects(consumer.activate(), /failed entry/);
      assert.equal(send('loadExtension', { extensionPath: dep.extensionPath }).error, undefined);
      assert.equal(await consumer.activate(), 'fixed');
      assert.equal(dep.exports, 'fixed');
    `);
  });
}

test('concurrent cyclic dependencies reject with involved IDs without leaving a pending activation', () => {
  runHost(`
    const a = load('a', 'exports.activate = () => 1;', { extensionDependencies: ['fixture.b'] });
    const b = load('b', 'exports.activate = () => 2;', { extensionDependencies: ['FIXTURE.A'] });
    const results = await Promise.allSettled([a.activate(), b.activate()]);
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      assert.match(result.reason.message, /cycl/i);
      assert.match(result.reason.message, /fixture\.a/i);
      assert.match(result.reason.message, /fixture\.b/i);
    }
    assert.equal(a.isActive || b.isActive, false);
    assert.equal(host._activationPromises.size, 0);
  `);
});

test('an extension cannot deadlock a declared dependency through a nested activate call', () => {
  runHost(`
    const a = load('caller', 'exports.activate = () => require("vscode").extensions.getExtension("fixture.callee").activate();');
    load('callee', 'exports.activate = () => true;', { extensionDependencies: ['fixture.caller'] });
    await assert.rejects(a.activate(), /cycl/i);
    assert.equal(host._activationPromises.size, 0);
  `);
});

test('API preserves void, null and false returns, handles modules without activate and skips declarative dependencies', () => {
  runHost(`
    const theme = load('theme', undefined);
    const ext = load('void', 'exports.secret = 42; exports.activate = () => {};', { extensionDependencies: ['fixture.theme'] });
    assert.equal(await ext.activate(), undefined);
    assert.equal(ext.exports, undefined);
    assert.equal(ext.isActive, true);
    assert.equal(theme.isActive, false);
    assert.equal(await load('nil', 'exports.activate = () => null;').activate(), null);
    assert.equal(await load('bool', 'exports.activate = () => false;').activate(), false);
    assert.equal((await load('plain', 'exports.foo = 123;').activate()).foo, 123);
  `);
});

test('catalog updates fire once, respect disposal and keep activation and deactivation IDs case insensitive', () => {
  runHost(`
    const changes = [], disposables = [];
    vs.extensions.onDidChange(function() { this.push(vs.extensions.all.map(e => e.id)); }, changes, disposables);
    const ext = load('Mixed', 'exports.activate = async c => { await Bun.sleep(5); return c; };');
    const reply = await send('activateExtension', {extensionId: 'FIXTURE.MIXED'});
    assert.equal(reply.result.activated, true);
    assert.equal(ext.isActive, true);
    assert.equal(ext.exports.extensionMode, vs.ExtensionMode.Production);
    assert.equal(ext.extensionKind, vs.ExtensionKind.UI);
    load('mixed', 'exports.activate = () => 0;');
    assert.deepEqual(changes, [['Fixture.Mixed']]);
    disposables[0].dispose();
    load('second', 'exports.activate = () => 1;');
    assert.equal(changes.length, 1);
    const done = await send('deactivateExtension', {extensionId: 'fixture.mixed'});
    assert.equal(done.result.deactivated, true);
    assert.equal(ext.isActive, false);
    assert.match((await send('activateExtension', {extensionId: 'fixture.absent'})).error, /fixture.absent/);
  `);
});

test('startup waits for matching language or command and respects the initial editor barrier', () => {
  runHost(`
    const lang = load('lang', 'exports.activate = () => 1;', { contributes: { languages: [{id:'foo'}] } });
    const startup = load('startup', 'exports.activate = () => 2;', { activationEvents: ['onStartupFinished'] });
    const command = load('command', 'exports.activate = () => require("vscode").commands.registerCommand("test.run", () => 3);',
      { contributes: {commands:[{ command: 'test.run' }]} });
    for (const ext of [lang, startup, command]) assert.equal((await start(ext.id)).result.deferred, true);
    send('documentOpened', { uri: 'file:///test.txt', languageId: 'plaintext', version: 1 });
    await tick();
    assert.equal(lang.isActive || startup.isActive || command.isActive, false);
    send('documentOpened', { uri: 'file:///test.foo', languageId: 'foo', version: 1 });
    await tick();
    assert.equal(lang.isActive, true);
    assert.equal(startup.isActive || command.isActive, false);
    send('editorsDelta', { addedEditors: [] });
    await tick();
    assert.equal(startup.isActive, true);
    assert.equal(await vs.commands.executeCommand('test.run'), 3);
    const late = load('late', 'exports.activate = () => 4;', { activationEvents: ['onLanguage:foo'] });
    await start(late.id);
    assert.equal(late.isActive, true);
    const legacy = load('legacy', 'exports.activate = () => 5;');
    await start(legacy.id);
    assert.equal(legacy.isActive, true);
    const explicit = load('explicit', 'exports.activate = () => 6;', { activationEvents: ['onLanguage:other'] });
    await send('activateExtension', {extensionId: explicit.id});
    assert.equal(explicit.isActive, true);
  `);
});

test('activation and command routing leave unrelated manifests untouched after catalog initialization', () => {
  runHost(`
    let reads = 0;
    for (let n = 0; n < 1000; n++) {
      host._registerExtension({
        id: 'filler.' + n, commandIds: ['filler.' + n],
        get activationEvents() { reads++; return ['onLanguage:filler' + n, 'onCommand:filler.' + n]; },
      }, 'unused');
    }
    const lang = load('lang', 'exports.activate = () => 1;', { contributes: { languages: [{ id: 'foo' }] } });
    const any = load('any', 'exports.activate = () => 2;', { activationEvents: ['onLanguage'] });
    const view = load('view', 'exports.activate = () => 3;', { contributes: { views: { sidebar: [{ id: 'box' }] } } });
    const command = load('command', 'exports.activate = () => require("vscode").commands.registerCommand("run", () => 4);',
      { activationEvents: ['onCommand:run'] });
    send('activateByEvent', { event: 'warmup' });
    reads = 0;
    for (let n = 0; n < 12; n++) {
      send('documentOpened', { uri: 'file:///' + n + '.foo', languageId: 'foo', version: 1 });
    }
    send('viewOpened', { viewId: 'box' });
    assert.equal((await send('executeCommand', { command: 'run' })).result, 4);
    assert.match((await send('executeCommand', { command: 'missing' })).error, /unknown command/);
    await tick();
    assert.ok([lang, any, view, command].every(ext => ext.isActive));
    assert.equal(reads, 0);
  `);
});

test('language-specific and generic activation preserve catalog order and deduplicate overlapping matches', () => {
  runHost(`
    globalThis.entered = [];
    for (const [name, activationEvents] of [
      ['any', ['onLanguage']],
      ['specific', ['onLanguage:typescript']],
      ['both', ['onLanguage', 'onLanguage:typescript']],
      ['unrelated', ['onLanguage:java']],
      ['last', ['onLanguage']],
    ]) {
      load(name, 'exports.activate = () => entered.push("' + name + '");', { activationEvents });
    }
    send('documentOpened', { uri: 'file:///app.ts', languageId: 'typescript', version: 1 });
    await tick();
    assert.deepEqual(entered, ['any', 'specific', 'both', 'last']);
  `);
});

test('replacing an inactive manifest retires old activation events and keeps command owner order', () => {
  runHost(`
    const old = load('Owner', 'exports.activate = () => 1;', { activationEvents: ['onLanguage:old', 'onCommand:old'] });
    const code = value => 'exports.activate = () => require("vscode").commands.registerCommand("run", () => ' + value + ');';
    const contributes = { commands: [{command:'run'}] };
    const other = load('other', code(2), { contributes });
    send('activateByEvent', { event: 'warmup' });
    load('owner', code(3), { contributes, version: '2.0.0' });
    send('documentOpened', { uri: 'file:///app.old', languageId: 'old', version: 1 });
    await tick();
    assert.equal(old.isActive, false);
    assert.match((await send('executeCommand', { command: 'old' })).error, /unknown command/);
    assert.equal(await vs.commands.executeCommand('run'), 3);
    assert.equal(other.isActive, false);
  `);
});

test('startup and wildcard activations yield to commands and dependencies without losing requests', () => {
  runHost(`
    globalThis.entered = [];
    const make = (name, events, extra) => load(name, 'exports.activate = () => entered.push("' + name + '");',
      { activationEvents: events, ...extra });
    const startup = Array.from({length: 16}, (_, n) => make('start' + n, ['onStartupFinished']));
    const dependency = make('dep', ['onStartupFinished']);
    const command = load('command', 'exports.activate = () => require("vscode").commands.registerCommand("fast", () => entered.slice());',
      { activationEvents: ['onStartupFinished'], extensionDependencies: ['fixture.dep'], contributes: { commands: [{ command:'fast' }] } });
    await Promise.all([...startup, dependency, command].map(ext => start(ext.id)));
    const wild = Array.from({length: 16}, (_, n) => make('wild' + n, ['*']));
    send('editorsDelta', { addedEditors: [] });
    const work = wild.map(ext => start(ext.id));
    send('documentOpened', { uri: 'file:///app.foo', languageId: 'foo', version: 1 });
    send('activateByEvent', { event: 'onStartupFinished' });
    const seen = await vs.commands.executeCommand('fast');
    assert.ok(seen.includes('dep'));
    assert.ok(seen.length < 10, 'unrelated startup modules ran before the command: ' + seen.length);
    const all = [...startup, ...wild, dependency];
    for (let n = 0; n < 100 && entered.length < all.length; n++) await tick();
    assert.equal(entered.length, all.length);
    assert.equal(new Set(entered).size, all.length);
    assert.ok((await Promise.all(work)).every(reply => reply.result.activated));
    assert.ok(all.every(ext => ext.isActive));
  `);
});

test('a cancelled startup never runs a stale module after deactivation or replacement', () => {
  runHost(`
    globalThis.entered = [];
    const plugin = name => load(name, 'exports.activate = () => entered.push("' + name + '");',
      { activationEvents: ['onStartupFinished'] });
    const plugins = ['early', 'keep', 'cancel', 'replace'].map(plugin);
    send('activateByEvent', { event: 'onStartupFinished' });
    const stopped = send('deactivateExtension', { extensionId: 'fixture.cancel' });
    load('replace', 'exports.activate = () => entered.push("new");', { activationEvents: ['onLanguage:new'] });
    await stopped;
    for (let n = 0; n < 8; n++) await tick();
    assert.deepEqual(entered, ['early', 'keep']);
    send('documentOpened', { uri: 'file:///app.new', languageId: 'new', version: 1 });
    await tick();
    assert.deepEqual(entered, ['early', 'keep', 'new']);
    assert.equal(plugins[2].isActive, false);
  `);
});

test('duplicate hot-loads preserve submitted startup and one stalled activation cannot block the queue', () => {
  runHost(`
    globalThis.release = Promise.withResolvers();
    const stalled = load('stalled', 'exports.activate = () => release.promise;');
    const plugin = load('requested', 'exports.activate = () => 42;');
    const slow = start(stalled.id);
    const pending = start(plugin.id);
    const same = send('loadExtension', { extensionPath: plugin.extensionPath });
    assert.equal(same.error, undefined);
    assert.equal((await pending).result.activated, true);
    assert.equal(plugin.exports, 42);
    assert.equal(stalled.isActive, false);
    release.resolve();
    assert.equal((await slow).result.activated, true);
  `);
});

test('shutdown cancels background requests even when startup events are replayed during cleanup', () => {
  runHost(`
    globalThis.entered = [];
    const plugin = load('background', 'exports.activate = () => entered.push("startup");', { activationEvents: ['*'] });
    const active = load('active', 'exports.activate = () => {}; exports.deactivate = () => Bun.sleep(35);');
    await active.activate();
    const pending = start(plugin.id);
    const shutdown = host.shutdown();
    send('activateByEvent', { event: 'onStartupFinished' });
    await shutdown;
    assert.match((await pending).error, /cancel/i);
    assert.deepEqual(entered, []);
  `);
});

for (const match of [true, false]) {
  test('shared workspace ' + (match ? 'hit' : 'miss') + ' cannot activate a replaced or deactivated extension', () => {
    runHost(`
      globalThis.entered = [];
      const plugin = name => load(name, 'exports.activate = () => entered.push("' + name + '");',
        { activationEvents: ['workspaceContains:gradle.properties', 'onStartupFinished'] });
      const plugins = ['replace', 'stop', 'keep'].map(plugin);
      const marker = Promise.withResolvers();
      let checks = 0;
      host._workspaceContains = () => { checks++; return marker.promise; };
      send('initialize', { workspaceFolders: [process.env.SIDEX_BUN_SHIM_DIR] });
      send('editorsDelta', { addedEditors: [] });
      const pending = plugins.map(ext => start(ext.id));
      load('replace', 'exports.activate = () => entered.push("new");', { activationEvents: ['onLanguage:new'] });
      await send('deactivateExtension', { extensionId: 'fixture.stop' });
      marker.resolve(${match});
      const results = await Promise.all(pending);
      await tick();
      assert.equal(checks, 1);
      assert.deepEqual(entered, ['keep']);
      assert.equal(results[2].result.activated, true);
      send('documentOpened', { uri: 'file:///file.new', languageId: 'new', version: 1 });
      await tick();
      assert.deepEqual(entered, ['keep', 'new']);
    `);
  });
}

test('workspace activation shares a live scan across initialization and startup, then rechecks after a miss', () => {
  runHost(`
    const root = fs.mkdtempSync(path.join(process.env.SIDEX_BUN_SHIM_DIR, 'android-'));
    const plugins = ['a', 'b', 'c'].map(name => load(name, 'exports.activate = () => 1;', {
      activationEvents: ['workspaceContains:**/{AndroidManifest.xml,settings.gradle.kts}'],
    }));
    const scan = Bun.Glob.prototype.scan;
    let scans = 0;
    Bun.Glob.prototype.scan = async function* (opts) {
      scans++;
      await tick();
      yield* scan.call(this, opts);
    };
    send('initialize', {workspaceFolders: [root]});
    const initial = await Promise.all(plugins.map(plugin => start(plugin.id)));
    assert.ok(initial.every(reply => reply.result.deferred));
    assert.equal(scans, 1);
    fs.mkdirSync(path.join(root, '.hidden', 'src'), {recursive: true});
    fs.writeFileSync(path.join(root, '.hidden', 'src', 'AndroidManifest.xml'), '');
    const later = await Promise.all(plugins.map(plugin => start(plugin.id)));
    assert.ok(later.every(reply => reply.result.activated));
    assert.equal(scans, 2);
    assert.ok(plugins.every(plugin => plugin.isActive));
  `);
});

test('workspace activation tries cheap exact markers before recursive searches across roots', () => {
  runHost(`
    const dir = process.env.SIDEX_BUN_SHIM_DIR;
    const roots = ['first', 'second'].map(name => fs.mkdtempSync(path.join(dir, name)));
    fs.writeFileSync(path.join(roots[1], 'settings.gradle'), '');
    const plugin = load('gradle', 'exports.activate = () => 1;', {
      activationEvents: ['workspaceContains:**/*.java', 'workspaceContains:settings.gradle'],
    });
    let scans = 0;
    Bun.Glob.prototype.scan = async function* () { scans++; };
    send('initialize', {workspaceFolders: roots});
    assert.equal((await start(plugin.id)).result.activated, true);
    assert.ok(plugin.isActive);
    assert.equal(scans, 0);
  `);
});

test('workspace activation bounds recursive scans and discards removed roots even when reopened at the same path', () => {
  runHost(`
    const root = fs.mkdtempSync(path.join(process.env.SIDEX_BUN_SHIM_DIR, 'android-'));
    const plugins = ['a', 'b', 'c', 'd'].map(name => load(name, 'exports.activate = () => 1;', {
      activationEvents: ['workspaceContains:**/' + name + '.kt'],
    }));
    const blocker = Promise.withResolvers();
    let active = 0, peak = 0, scans = 0, old = true;
    Bun.Glob.prototype.scan = async function* () {
      const stale = old;
      scans++;
      peak = Math.max(peak, ++active);
      try {
        await blocker.promise;
        if (stale) yield 'old.kt';
      } finally { active--; }
    };
    send('initialize', {workspaceFolders: [root]});
    const initial = plugins.map(p => start(p.id));
    await tick();
    send('initialize', {workspaceFolders: []});
    old = false;
    send('initialize', {workspaceFolders: [root]});
    const next = plugins.map(p => start(p.id));
    blocker.resolve();
    const replies = await Promise.all([...initial, ...next]);
    assert.ok(replies.every(reply => reply.result.deferred));
    assert.ok(plugins.every(p => !p.isActive));
    assert.ok(peak > 0 && peak <= 2, 'peak searches: ' + peak);
    assert.equal(scans, peak + plugins.length);
  `);
});

test('workbench distinguishes startup and hot-install from explicit activation', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('private _onHandshake('), source.indexOf('private _syncExtensionState('))
    + source.slice(source.indexOf('private async _hotLoadInstalledExtension('), source.indexOf('private async _listenForWasmLoad('));
  const { code } = await transform(`class Client { ${methods} }`, {loader: 'ts'});
  const Client = new Function('setTimeout', code + '\nreturn Client;')(() => {});
  const calls = [];
  const client = Object.assign(new Client(), {
    _workerReady: true, _connected: true, _nextId: () => 1,
    _syncExtensionState: async () => true, _syncOpenDocuments() {}, _syncActiveEditor() {}, _startEditorTracking() {},
    _send: msg => calls.push(msg.params), _request: async () => ({ extensionId: 'fixture.installed' }),
    logService: { info() {}, warn() {} },
  });
  await client._onHandshake({ extensionCount: 1, extensions: [{id: 'fixture.startup'}] });
  await client._hotLoadInstalledExtension({ identifier: {id: 'fixture.installed'}, local: {location: {scheme: 'file', fsPath: '/installed'}} });
  expect(calls).toEqual([{extensionId: 'fixture.startup', startup: true}, {extensionId: 'fixture.installed', startup: true}]);
});
