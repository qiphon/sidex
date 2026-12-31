import { test, expect } from 'bun:test';
import ts from 'typescript';
import { readFileSync } from 'node:fs';

const source = readFileSync('src/vs/workbench/contrib/scm/browser/git.contribution.ts', 'utf8').replaceAll('\r\n', '\n');
const native = readFileSync('src-tauri/src/commands/git.rs', 'utf8').replaceAll('\r\n', '\n');

test('SCM asks for just the first sorted repo, keeping full discovery available', () => {
	expect(source).toMatch(/'git_find_repos',\s*\{[^}]*max_depth:\s*5,\s*first_only:\s*true/);
	expect(native).toMatch(
		/#\[tauri::command\(rename_all = "snake_case"\)\]\s*pub async fn git_find_repos\([^)]+max_depth: Option<usize>,\s*first_only: Option<bool>/
	);
	expect(native).toContain('sidex_git::find_git_repos(');
});

test('git subprocess calls on the SCM startup path leave the async executor', () => {
	for (const name of ['git_status', 'git_is_repo', 'git_log', 'git_run']) {
		const start = native.indexOf('pub async fn ' + name + '(');
		expect(start).toBeGreaterThan(0);
		expect(native.slice(start, native.indexOf('\n}', start))).toMatch(/spawn_blocking|run_blocking/);
	}
});

// Use the provider's actual refresh methods with controlled IPC completion order.
const start = source.indexOf('async getOriginalResource(', source.indexOf('class TauriGitSCMProvider'));
const methods = source.slice(start, source.indexOf('\n}', start));
const js = ts.transpileModule('class Provider {' + methods + '}', {
	compilerOptions: { target: ts.ScriptTarget.ES2022 }
}).outputText;
const decorationStart = source.indexOf('class TauriGitDecorationProvider');
const decorationJs = ts.transpileModule(source.slice(decorationStart, source.indexOf('\n}', decorationStart) + 2), {
	compilerOptions: { target: ts.ScriptTarget.ES2022 }
}).outputText;
function provider(status) {
	let pending;
	const calls = {
		batches: [],
		tick() {
			const run = pending;
			pending = undefined;
			run?.();
		},
		notifications: 0,
		yields: 0,
		groups: 0,
		branches: [],
		statuses: 0
	};
	const Decorations = new Function('Emitter', 'RunOnceScheduler', decorationJs + '; return TauriGitDecorationProvider;')(
		class {
			fire(batch) {
				calls.batches.push(batch);
			}
			dispose() {}
		},
		class {
			constructor(run) {
				this.run = run;
			}
			schedule() {
				pending = this.run;
			}
			isScheduled() {
				return !!pending;
			}
			dispose() {
				pending = undefined;
			}
		}
	);
	let time = 0;
	const Provider = new Function(
		'invokeGit',
		'readGitBranchStatus',
		'URI',
		'TauriGitResource',
		'localize',
		'performance',
		'timeout',
		js + '; return Provider;'
	)(
		async command => {
			if (command === 'git_log') return [];
			expect(command).toBe('git_status');
			return status(++calls.statuses);
		},
		async () => ({}),
		{ joinPath: (_, name) => name },
		class Resource {
			constructor(group, path, change) {
				this.change = change;
			}
		},
		(_, message) => message,
		{ now: () => (time += 10) },
		async () => {
			calls.yields++;
			calls.onYield?.();
		}
	);
	const group = () => ({
		resources: [],
		setResources(items) {
			this.resources = items;
			calls.groups++;
		}
	});
	const observable = () => ({
		get() {
			return this.value;
		},
		set(value) {
			this.value = value;
		}
	});
	const instance = Object.assign(new Provider(), {
		rootUri: { fsPath: '/root' },
		decorations: new Decorations(),
		_store: { isDisposed: false },
		_refreshId: 0,
		logService: { warn() {} },
		_onDidChangeResources: {
			fire() {
				calls.notifications++;
			}
		},
		_onDidChangeResourceGroups: { fire() {} },
		_statusBarCommands: {
			set(commands) {
				calls.branches.push(commands[0].title);
			}
		},
		_actionButton: observable(),
		_count: observable(),
		mergeGroup: group(),
		_stagedGroup: group(),
		_changesGroup: group()
	});
	return { instance, calls };
}

const snapshot = (changes = [], branch = 'main') => ({ branch, merge_in_progress: false, changes });

test('a slow poll is superseded by a single trailing refresh that all actions can await', async () => {
	const first = Promise.withResolvers();
	const last = Promise.withResolvers();
	const { instance, calls } = provider(i => (i === 1 ? first.promise : last.promise));
	const poll = instance.refresh('poll');
	const actions = Array.from({ length: 12 }, () => instance.refresh());
	let done = 0;
	for (const action of actions) action.then(() => done++);
	await Bun.sleep(0);
	expect(calls.statuses).toBe(1);
	first.resolve(snapshot([], 'stale'));
	await Bun.sleep(0);
	expect(calls.statuses).toBe(2);
	expect(calls.branches).toEqual([]);
	expect(done).toBe(0);
	last.resolve(snapshot([], 'current'));
	await Promise.all([poll, ...actions]);
	expect(calls.branches).toEqual(['$(git-branch) current']);
});

test('overlapping passive polls never starve the initial result and disposal drops it', async () => {
	for (const disposed of [true, false]) {
		const pending = Promise.withResolvers();
		const { instance, calls } = provider(() => pending.promise);
		const runs = [instance.refresh(), instance.refresh('poll'), instance.refresh('poll')];
		instance._store.isDisposed = disposed;
		pending.resolve(snapshot());
		await Promise.all(runs);
		expect(calls.statuses).toBe(1);
		expect(calls.notifications).toBe(disposed ? 0 : 1);
	}
});

test('unchanged files retain SCM resources while blob changes, branch state and counts update', async () => {
	let changes = [{ path: 'a.kt', staged: true, status: 'modified', head_oid: '1', index_oid: '2' }];
	const { instance, calls } = provider(i => snapshot(structuredClone(changes), 'branch' + i));
	await instance.refresh();
	const original = instance._stagedGroup.resources[0];
	await instance.refresh();
	expect(calls.notifications).toBe(1);
	expect(calls.groups).toBe(3);
	expect(instance._stagedGroup.resources[0]).toBe(original);
	expect(calls.branches.at(-1)).toContain('branch2');
	changes[0].index_oid = '3';
	await instance.refresh();
	expect(instance._stagedGroup.resources[0]).not.toBe(original);
	changes.push({ ...changes[0], staged: false });
	await instance.refresh();
	expect(instance._count.get()).toBe(1);
	expect(instance._changesGroup.resources).toHaveLength(1);
	expect(instance._stagedGroup.resources).toHaveLength(1);
});

test('large untracked groups yield to input without truncating files or notifying twice', async () => {
	const changes = Array.from({ length: 5000 }, (_, n) => ({ path: 'app/' + n, status: 'untracked', staged: false }));
	const { instance, calls } = provider(() => snapshot(changes));
	await instance.refresh();
	expect(calls.yields).toBeGreaterThan(0);
	expect(calls.notifications).toBe(1);
	expect(instance._changesGroup.resources).toHaveLength(changes.length);
	expect(instance._count.get()).toBe(changes.length);
});

test('an action during a large refresh supersedes the entire old snapshot, including history', async () => {
	const changes = Array.from({ length: 1024 }, (_, n) => ({ path: 'app/' + n, status: 'untracked', staged: false }));
	const { instance, calls } = provider(i => (i === 1 ? snapshot(changes, 'old') : snapshot([], 'new')));
	const refs = [];
	instance._historyProviderInstance = {
		updateRef(name) {
			refs.push(name);
		}
	};
	let queued;
	calls.onYield = () => {
		queued ??= instance.refresh();
	};
	await instance.refresh();
	await queued;
	expect(refs).toEqual(['new']);
	expect(calls.notifications).toBe(1);
	expect(calls.groups).toBe(3);
});

test('file saves while status is running share one fresh result and do not starve the first render', async () => {
	const first = Promise.withResolvers();
	const { instance, calls } = provider(i => (i === 1 ? first.promise : snapshot([], 'after-save')));
	const initial = instance.refresh();
	const saves = Array.from({ length: 12 }, () => instance.refresh('file'));
	first.resolve(snapshot([], 'initial'));
	await Promise.all([initial, ...saves]);
	expect(calls.statuses).toBe(2);
	expect(calls.branches).toEqual(['$(git-branch) initial', '$(git-branch) after-save']);
});

test('decoration changes are bounded, deduplicated, and keep the latest staged state', async () => {
	let changes = Array.from({ length: 800 }, (_, n) => ({ path: 'app/' + n, status: 'modified', staged: false }));
	changes.push({ ...changes[0], staged: true });
	const { instance, calls } = provider(() => snapshot(changes));
	await instance.refresh();
	calls.tick();
	expect(calls.batches).toHaveLength(1);
	expect(calls.batches[0].length).toBeLessThanOrEqual(256);
	expect(instance.decorations._decorationMap.get('app/0').staged).toBe(false);
	changes = changes.slice(1);
	await instance.refresh();
	for (let i = 0; i < 6; i++) calls.tick();
	expect(instance.decorations._decorationMap.get('app/0').staged).toBe(true);
	const affected = calls.batches.flat();
	expect(new Set(affected).size).toBe(800);
	expect(affected).toHaveLength(801);
	calls.batches.length = 0;
	changes = changes.slice(1);
	await instance.refresh();
	calls.tick();
	expect(calls.batches.flat()).toEqual(['app/1']);
	changes = [];
	await instance.refresh();
	instance.decorations.dispose();
	calls.tick();
	expect(calls.batches.flat()).toEqual(['app/1']);
});
