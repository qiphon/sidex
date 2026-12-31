import { test, expect } from 'bun:test';
import ts from 'typescript';
import { DisposableStore } from '../../src/vs/base/common/lifecycle.ts';
import { Emitter } from '../../src/vs/base/common/event.ts';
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
function provider(status, branch = () => 'topic\n') {
	const store = new DisposableStore();
	const container = store.add(new Emitter());
	const pane = store.add(new Emitter());
	const views = {
		onDidChangeViewContainerVisibility: container.event,
		onDidChangeViewVisibility: pane.event,
		isViewContainerVisible: () => false,
		isViewVisible: () => false,
		container,
		pane
	};
	let pending;
	const calls = {
		branchReads: [],
		tracked: [],
		busy: 0,
		warnings: [],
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
		'DisposableStore',
		'IntervalTimer',
		'workspaceStartup',
		'VIEWLET_ID',
		'VIEW_PANE_ID',
		js + '; return Provider;'
	)(
		async (command, args) => {
			if (command === 'git_run') {
				calls.branchReads.push(args);
				return branch();
			}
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
		},
		DisposableStore,
		class {
			cancelAndSet(fn, ms) {
				calls.poll = { fn, ms };
			}
			dispose() {
				calls.poll = undefined;
			}
		},
		{
			track(request) {
				calls.tracked.push(calls.statuses);
				calls.busy++;
				return request.finally(() => calls.busy--);
			},
			schedule(kind, run) {
				calls.initial = { kind, run, cancelled: false };
				return {
					dispose() {
						calls.initial.cancelled = true;
					}
				};
			}
		},
		'workbench.view.scm',
		'workbench.scm'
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
		logService: {
			warn(...args) {
				calls.warnings.push(args);
			}
		},
		_register(value) {
			return store.add(value);
		},
		dispose() {
			this._store.isDisposed = true;
			store.dispose();
		},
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
	return { instance, calls, views };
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

test('hidden SCM shows the current branch before idle, with no status scans or polling', async () => {
	const { instance, calls, views } = provider(() => snapshot());
	instance.startAutoRefresh(views);
	await instance.refresh('file');
	await Bun.sleep(0);
	expect(calls.initial.kind).toBe('git');
	expect(calls.branchReads).toEqual([{ path: '/root', args: ['branch', '--show-current'] }]);
	expect(calls.branches).toEqual(['$(git-branch) topic']);
	expect(calls.statuses).toBe(0);
	expect(calls.poll).toBeUndefined();
	await calls.initial.run();
	expect(calls.statuses).toBe(1);
	expect(calls.poll.ms).toBe(10000);
	await calls.poll.fn();
	expect(calls.statuses).toBe(2);
	instance.dispose();
	expect(calls.poll).toBeUndefined();
});

test('visible SCM or revealing the moved changes pane bypasses idle exactly once', async () => {
	for (const phase of ['visible', 'container', 'pane']) {
		const { instance, calls, views } = provider(() => snapshot());
		views.isViewContainerVisible = id => phase === 'visible' && id === 'workbench.view.scm';
		instance.startAutoRefresh(views);
		if (phase === 'visible') {
			expect(calls.initial).toBeUndefined();
			expect(calls.branchReads).toHaveLength(0);
		} else {
			views.container.fire({ id: 'other', visible: true });
			views.pane.fire({ id: 'workbench.scm', visible: false });
			expect(calls.statuses).toBe(0);
			views[phase].fire({ id: phase === 'container' ? 'workbench.view.scm' : 'workbench.scm', visible: true });
			expect(calls.initial.cancelled).toBe(true);
			await calls.initial.run();
		}
		views.container.fire({ id: 'workbench.view.scm', visible: true });
		await Bun.sleep(0);
		expect(calls.statuses).toBe(1);
		instance.dispose();
	}
});

test('manual refresh and status-dependent commands bypass idle and share a pending first status', async () => {
	for (const manual of [false, true]) {
		const current = Promise.withResolvers();
		const branch = Promise.withResolvers();
		const { instance, calls, views } = provider(
			() => current.promise,
			() => branch.promise
		);
		instance.startAutoRefresh(views);
		const read = manual ? instance.refresh() : instance.ensureInitialStatus();
		const check = instance.ensureInitialStatus();
		expect(calls.initial.cancelled).toBe(true);
		expect(calls.statuses).toBe(1);
		expect(calls.poll).toBeUndefined();
		current.resolve(snapshot([], 'new-branch'));
		await Promise.all([read, check]);
		branch.resolve('old-branch');
		await calls.initial.run();
		await instance.ensureInitialStatus();
		await Bun.sleep(0);
		expect(calls.statuses).toBe(1);
		expect(calls.branches).toEqual(['$(git-branch) new-branch']);
		instance.dispose();
	}
});

test('disposing during startup prevents stale branch publication, queued scans, and polling', async () => {
	const { instance, calls, views } = provider(() => snapshot());
	instance.startAutoRefresh(views);
	instance.dispose();
	expect(calls.initial.cancelled).toBe(true);
	await calls.initial.run();
	await Bun.sleep(0);
	expect(calls.branches).toEqual([]);
	expect(calls.statuses).toBe(0);
	expect(calls.poll).toBeUndefined();
});

test('an unexpected background status error is reported and the next poll can recover', async () => {
	const { instance, calls, views } = provider(() => snapshot());
	const read = instance._refreshOnce;
	instance._refreshOnce = async () => {
		throw new Error('unavailable');
	};
	instance.startAutoRefresh(views);
	await calls.initial.run();
	expect(calls.warnings).toHaveLength(1);
	instance._refreshOnce = read;
	await calls.poll.fn();
	expect(calls.statuses).toBe(1);
	instance.dispose();
});

test('a preflight follows the replacement when a mutation supersedes the first status', async () => {
	const first = Promise.withResolvers();
	const { instance, calls, views } = provider(i => (i === 1 ? first.promise : snapshot([], 'after-mutation')));
	instance.startAutoRefresh(views);
	const preflight = instance.ensureInitialStatus();
	const mutation = instance.refresh();
	first.resolve(snapshot([], 'stale'));
	await Promise.all([preflight, mutation]);
	expect(calls.branches).toEqual(['$(git-branch) after-mutation']);
	expect(calls.statuses).toBe(2);
	instance.dispose();
});

test('a file event just before idle cannot schedule another scan behind the first one', async () => {
	const { instance, calls, views } = provider(() => snapshot());
	let scheduled = 0;
	instance._fileRefresh = {
		schedule() {
			scheduled++;
		}
	};
	instance.startAutoRefresh(views);
	instance.onFileOperation();
	await calls.initial.run();
	expect(scheduled).toBe(0);
	expect(calls.statuses).toBe(1);
	instance.onFileOperation();
	expect(scheduled).toBe(1);
	instance.dispose();
});

test('a failed preflight reports unavailable status without repeatedly scanning', async () => {
	const { instance, calls, views } = provider(() => {
		throw new Error('git unavailable');
	});
	instance.startAutoRefresh(views);
	await expect(instance.ensureInitialStatus()).rejects.toThrow('Could not read repository status');
	expect(calls.statuses).toBe(1);
	expect(calls.warnings).toHaveLength(1);
	instance.dispose();
});

test('an immediate first status starts before tracking, keeps indexing informed and shares its promise', async () => {
	for (const trigger of ['visible', 'revealed', 'manual', 'preflight']) {
		const read = Promise.withResolvers();
		const { instance, calls, views } = provider(() => read.promise);
		views.isViewVisible = () => trigger === 'visible';
		instance.startAutoRefresh(views);
		if (trigger === 'revealed') views.container.fire({ id: 'workbench.view.scm', visible: true });
		const userAction =
			trigger === 'manual' ? instance.refresh() : trigger === 'preflight' ? instance.ensureInitialStatus() : undefined;
		expect(calls.tracked).toEqual([1]);
		expect(calls.busy).toBe(1);
		const shared = instance.refresh('poll');
		expect(instance.refresh('poll')).toBe(shared);
		if (trigger === 'manual') expect(userAction).toBe(shared);
		read.resolve(snapshot());
		await Promise.all([shared, userAction]);
		expect(calls.busy).toBe(0);
		await instance.refresh('poll');
		expect(calls.tracked).toEqual([1]);
		instance.dispose();
	}
});
