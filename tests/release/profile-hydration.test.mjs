import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { UserDataProfilesService } from '../../src/vs/platform/userDataProfile/common/userDataProfile.ts';
import { revive } from '../../src/vs/base/common/marshalling.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { extUri } from '../../src/vs/base/common/resources.ts';
import { raceTimeout } from '../../src/vs/base/common/async.ts';

// Execute the real registry and workbench selection in isolation. Do not replace
// the Tauri bindings or browser globals for other release tests in this process.
const browser = readFileSync('src/vs/platform/userDataProfile/browser/userDataProfile.ts', 'utf8');
const main = readFileSync('src/vs/workbench/browser/web.main.ts', 'utf8');
const source = browser.slice(browser.indexOf('export class BrowserUserDataProfilesService'))
  .replace('export class', 'class').replace(/@I\w+ /g, '');
const select = main.slice(main.indexOf('serviceCollection.set(IUserDataProfilesService, userDataProfilesService);') +
  'serviceCollection.set(IUserDataProfilesService, userDataProfilesService);'.length, main.indexOf('const userDataProfileService = new UserDataProfileService'));
const getter = main.slice(main.indexOf('private async getCurrentProfile('), main.indexOf('\n\t}', main.indexOf('private async getCurrentProfile(')) + 3);
const transpile = new Bun.Transpiler({loader: 'ts'});
const factory = new Function('UserDataProfilesService', 'revive', 'BroadcastDataChannel', 'localStorage', 'loadTauri', 'raceTimeout',
  transpile.transformSync(`const PROFILES_CHANGED_EVENT = 'sidex://profiles/changed';
    ${source}
    class Bootstrap {
      ${getter}
      async open(workspace, userDataProfilesService, environmentService) {
        ${select}
        return currentProfile;
      }
    }
  `) + ';return [BrowserUserDataProfilesService, new Bootstrap()];');

const workspace = { id: 'demo', uri: URI.file('/demo') };
const profile = { name: 'Dev', location: URI.file('/User/profiles/dev').toJSON() };
const associations = { workspaces: { [workspace.uri.toString()]: 'dev' } };

function setup(load, cache = {}, maxWait = 500) {
  const commands = [];
  const storage = {
    getItem: key => cache[key] ?? null,
    setItem: (key, value) => { cache[key] = value; }
  };
  let changed;
  const bindings = {
    invoke: async command => { commands.push(command); return load(command); },
    listen: async (_, handler) => { changed = handler; return () => {}; }
  };
  class Channel {
    onDidReceiveData() { return { dispose() {} }; }
    postData() {}
    dispose() {}
  }
  const [Registry, bootstrap] = factory(UserDataProfilesService, revive, Channel, storage, async () => bindings,
    (promise, wait, onTimeout) => raceTimeout(promise, Math.min(maxWait, wait), onTimeout));
  const registry = new Registry({ userRoamingDataHome: URI.file('/User'), cacheHome: URI.file('/Cache') }, {}, { extUri },
    { warn() {}, error(e) { throw e; } });
  return { registry, commands, cache, changed: () => changed(), open: (options = {}) => bootstrap.open(workspace, registry, { options }) };
}

test('cold startup awaits one registry snapshot before selecting and associating the workspace', async () => {
  const disk = Promise.withResolvers();
  const { registry, commands, open } = setup(command => command === 'profiles_load' ? [profile] : disk.promise);
  expect(registry.profiles.map(p => p.name)).toEqual(['Default']);
  const selected = open();
  await Bun.sleep(0);
  disk.resolve(associations);
  expect((await selected).name).toBe('Dev');
  expect(commands).toEqual(['profiles_load', 'profiles_load_associations']);
  registry.dispose();
});

test('stalled disk falls back to cache without creating a missing named profile or overwriting the registry', async () => {
  const stalled = Promise.withResolvers();
  const cache = { userDataProfiles: JSON.stringify([profile]), profileAssociations: JSON.stringify(associations) };
  const before = { ...cache };
  const { registry, commands, open } = setup(() => stalled.promise, cache, 15);
  expect((await open({ profile: { name: 'NotCached' } })).name).toBe('Dev');
  stalled.resolve([]);
  await Bun.sleep(0);
  expect(cache).toEqual(before);
  expect(commands).toEqual(['profiles_load', 'profiles_load_associations']);
  registry.dispose();
}, 1000);

test('a local edit during a disk reload is saved and wins over the older snapshot', async () => {
  const disk = Promise.withResolvers();
  const { registry, commands, cache, open, changed } = setup(command => {
    if (command === 'profiles_load') return commands.length > 2 ? disk.promise : [profile];
    if (command === 'profiles_load_associations') return associations;
  });
  await open();
  changed();
  await Bun.sleep(0);
  registry.saveStoredProfiles([{ ...profile, name: 'Edited' }]);
  disk.resolve([profile]);
  await Bun.sleep(0);
  expect(commands).toContain('profiles_save');
  expect(JSON.parse(cache.userDataProfiles)[0].name).toBe('Edited');
  registry.dispose();
});

test('failed association read does not publish a partial snapshot or replace the last usable profile', async () => {
  const cache = { userDataProfiles: JSON.stringify([profile]), profileAssociations: JSON.stringify(associations) };
  const { registry, commands, open } = setup(command => {
    if (command === 'profiles_load') return [];
    throw new Error('associations unavailable');
  }, cache);
  expect((await open()).name).toBe('Dev');
  expect(commands).toEqual(['profiles_load', 'profiles_load_associations']);
  expect(JSON.parse(cache.userDataProfiles)).toEqual([profile]);
  registry.dispose();
});

test('workspace switch waits for the new profile storage and restarts extensions just once', async () => {
  const manager = readFileSync('src/vs/workbench/services/userDataProfile/browser/userDataProfileManagement.ts', 'utf8');
  const body = manager.slice(manager.indexOf('export class UserDataProfileManagementService'), manager.indexOf('\nregisterSingleton('))
    .replace('export class', 'class').replace(/@I\w+ /g, '');
  const Manager = new Function('Disposable', 'toWorkspaceIdentifier', 'isEmptyWorkspaceIdentifier', 'localize', 'equals',
    transpile.transformSync(body) + ';return UserDataProfileManagementService;')(
      class { _register() {} }, w => w, () => false, key => key, Object.is
    );
  const current = { id:'project', workspaces:[workspace.uri] };
  const target = { id:'default' };
  const storage = Promise.withResolvers();
  let listener;
  let starts = 0;
  let stops = 0;
  const profiles = {
    profiles: [current, target],
    onDidChangeProfiles(fn) { listener = fn; },
    async setProfileForWorkspace() {
      this.profiles = [{ id:current.id }, { id:target.id, workspaces:[workspace.uri] }];
      listener({ updated:this.profiles, added:[], removed:[] });
    }
  };
  const active = {
    currentProfile: current, onDidChangeCurrentProfile() {},
    async updateCurrentProfile(p) { this.currentProfile = p; await storage.promise; }
  };
  const service = new Manager(profiles, active, {}, {}, { getWorkspace:()=>({folders:[workspace]}) }, {
    async stopExtensionHosts(){ stops++; return true; },
    async startExtensionHosts(){ starts++; }
  }, {}, {}, {}, {}, { extUri }, {});
  let finished = false;
  const switched = service.switchProfile(target).then(()=>{ finished = true; });
  await Bun.sleep(1);
  expect(finished).toBe(false);
  expect(starts).toBe(0);
  storage.resolve();
  await switched;
  expect(active.currentProfile.id).toBe(target.id);
  expect(stops).toBe(1);
  expect(starts).toBe(1);
});
