import { expect, test } from 'bun:test';
import { TeamHost } from '../../src/vs/workbench/contrib/sidexChat/browser/teamHost.ts';
import { TeamHub } from '../../src/vs/workbench/contrib/sidexChat/browser/teamHub.ts';

const root = '/project';
const options = {
	root,
	cwd: root,
	mode: 'agent',
	permission: 'auto_edits',
	model: 'provider/model',
	url: 'ws://old?token=private-key',
	concurrency: 2,
	budgetUSD: 0,
	isolated: false,
};
const fresh = { root, mode: 'agent', permission: 'auto_all', url: 'ws://new' };
const tick = () => Bun.sleep(4);
async function until(condition) {
	for (let i = 0; i < 250; i++) {
		if (await condition()) return;
		await tick();
	}
	throw Error('Timeout waiting for ' + condition.toString());
}
const plan = JSON.stringify({
	tasks: [
		{ id: 'done', title: 'Investigate', goal: 'inspect', paths: [] },
		{ id: 'pending', title: 'Implement', goal: 'add file', paths: ['a.ts'], dependsOn: ['done'] },
	],
});
const copy = x => JSON.parse(JSON.stringify(x));
function database() {
	const db = {
		record: null,
		locked: false,
		writes: [],
		reports: [],
		pending: false,
		disabled: false,
		failSave: false,
		failReport: false,
	};
	db.boot = async () => {
		const sockets = [],
			errors = [],
			events = [];
		const socket = url => {
			const s = {
				url,
				sent: [],
				send(m) {
					s.sent.push(JSON.parse(m));
				},
				close() {},
				emit(data) {
					s.onmessage({ data: JSON.stringify(data) });
				},
				finish(content) {
					s.emit({ type: 'text', content });
					s.emit({ type: 'done' });
				},
				write(id, content) {
					s.emit({
						type: 'tool_request',
						name: 'write_file',
						tool_call_id: id,
						arguments: JSON.stringify({ path: 'a.ts', content }),
					});
				},
			};
			sockets.push(s);
			queueMicrotask(() => s.onopen());
			return s;
		};
		const invoke = async (cmd, args) => {
			switch (cmd) {
				case 'team_host_list':
					return { local: 'local', hosts: ['local'] };
				case 'team_host_call':
					return copy(await host.receive('local', copy(args.request)));
				case 'team_host_claim':
					if (db.locked || db.record) return false;
					return (db.locked = true);
				case 'team_host_release':
					db.locked = false;
					return;
				case 'team_host_busy':
					return;
				case 'team_checkpoint_list':
					return db.record && !db.locked ? [copy(db.record.info)] : [];
				case 'team_checkpoint_discard':
				case 'team_checkpoint_claim': {
					if (db.locked || !db.record || db.record.info.ticket !== args.ticket) throw Error('Stale ticket');
					if (cmd === 'team_checkpoint_discard') {
						db.record = null;
						return;
					}
					db.locked = true;
					return copy(db.record);
				}
				case 'team_checkpoint_save':
					if (!db.locked || db.failSave) throw Error('Disk full');
					db.record = copy(args.checkpoint);
					return;
				case 'settings_get':
					return db.disabled ? [] : [options.model];
				case 'agent_team_tool':
					db.writes.push([args.request, copy(db.record)]);
					if (db.pending) return new Promise(() => {});
					return { output: 'OK', version: 'v1' };
				case 'session_save_message':
					if (db.failReport) throw Error('Busy');
					if (args.teamTurn !== db.record?.info.turn) throw Error('Wrong team turn');
					db.reports.push(copy(args));
					db.record = null;
					return;
				default:
					throw Error(cmd);
			}
		};
		const host = new TeamHost(invoke, { setItem() {} }, socket);
		const hub = new TeamHub((...e) => events.push(e), new EventTarget());
		hub.onError(e => errors.push(e));
		hub.connect(invoke);
		await hub.refresh();
		return {
			hub,
			sockets,
			errors,
			events,
			host,
			close() {
				hub.dispose();
				db.locked = false;
			},
		};
	};
	db.work = async () => {
		const f = await db.boot();
		await f.hub.start('session', options, 'original goal', 'Build it');
		await tick();
		f.sockets[0].finish(plan);
		await tick();
		f.sockets[1].finish('evidence from first worker');
		await tick();
		return f;
	};
	return db;
}

test('restoring an interrupted worker reuses the original graph, handoff, supplements and current endpoint', async () => {
	const db = database();
	const one = await db.work();
	await one.hub.refresh();
	await one.hub.active.supplement('pending', 'keep my changes');
	one.close();
	const two = await db.boot();
	try {
		const [item] = two.hub.recoverable;
		expect(item).toMatchObject({
			root,
			session: 'session',
			done: 2,
			total: 5,
			models: [options.model],
			finalizing: false,
		});
		expect(JSON.stringify(item)).not.toContain('original goal');
		expect(JSON.stringify(db.record)).not.toContain('private-key');
		expect(two.sockets).toHaveLength(0);
		expect(await two.hub.resume(item, fresh)).toBe(true);
		await tick();
		expect(two.sockets).toHaveLength(1);
		expect(two.sockets[0].url).toBe('ws://new');
		const msg = two.sockets[0].sent[0];
		expect(msg.sidex_team_role).toBe('worker');
		expect(msg.message).toContain('evidence from first worker');
		expect(msg.message).toContain('keep my changes');
		expect(two.hub.recoverable).toHaveLength(0);
		two.sockets[0].finish('implemented');
		await tick();
		two.sockets[1].finish('{"passed":true,"summary":"verified"}');
		await tick();
		two.sockets[2].finish('final');
		await tick();
		await two.hub.refresh();
		expect(db.record).toBeNull();
		expect(db.reports).toHaveLength(1);
		expect(db.reports[0]).toMatchObject({ sessionId: 'session', teamTurn: item.turn });
		expect(db.reports[0].content).toContain('final');
	} finally {
		two.close();
	}
});

test('writes are recorded before dispatch and duplicate actions do not execute after restart', async () => {
	const db = database(),
		a = await db.work();
	a.sockets[2].write('original', 'private argument');
	await until(() => (db.pending ? db.writes.length : a.sockets[2].sent.length > 1));
	a.close();
	const b = await db.boot();
	try {
		expect(db.writes).toHaveLength(1);
		expect(db.writes[0][1].info.uncertain).toBe(true);
		expect(db.record.info.uncertain).toBe(false);
		expect(JSON.stringify(db.record)).not.toContain('private argument');
		const info = b.hub.recoverable[0];
		await b.hub.resume(info, fresh);
		b.hub.select('session');
		await tick();
		expect(b.hub.state.files).toEqual(['a.ts']);
		b.sockets[0].write('repeated', 'private argument');
		await until(() => b.sockets[0].sent.length > 1);
		expect(db.writes).toHaveLength(1);
		expect(b.sockets[0].sent[1].output).toContain('未重复执行');
		b.sockets[0].write('next', 'different');
		await until(async () => {
			await b.hub.refresh();
			return b.hub.state.approvals.length;
		});
		expect(b.hub.state.approvals).toHaveLength(1);
		expect(db.writes).toHaveLength(1);
	} finally {
		b.hub.active?.cancel();
		await tick();
		b.close();
	}
});

test('a crash in an effect forces a new, explicit decision and never silently replays', async () => {
	const db = database(),
		a = await db.work();
	db.pending = true;
	a.sockets[2].write('original', 'private argument');
	await until(() => (db.pending ? db.writes.length : a.sockets[2].sent.length > 1));
	a.close();
	const b = await db.boot();
	try {
		const info = b.hub.recoverable[0];
		expect(info.uncertain).toBe(true);
		await b.hub.resume(info, fresh);
		b.hub.select('session');
		await tick();
		b.sockets[0].write('new', 'private argument');
		await until(async () => {
			await b.hub.refresh();
			return b.hub.state.approvals.length;
		});
		expect(db.writes).toHaveLength(1);
		expect(b.hub.state.approvals[0].detail).toContain('未确认');
		await b.hub.state.approvals[0].decide(false);
		expect(db.writes).toHaveLength(1);
	} finally {
		b.hub.active?.cancel();
		await tick();
		b.close();
	}
});

test('a stale window cannot restore or discard an active checkpoint and invalid projects and models are rejected', async () => {
	const db = database(),
		a = await db.work();
	a.close();
	const b = await db.boot(),
		c = await db.boot();
	try {
		const [info] = b.hub.recoverable;
		expect(await b.hub.resume(info, { ...fresh, root: '/other' })).toBe(false);
		expect(await b.hub.resume(info, { ...fresh, mode: 'ask' })).toBe(false);
		db.disabled = true;
		expect(await b.hub.resume(info, fresh)).toBe(false);
		expect(db.locked).toBe(false);
		db.disabled = false;
		expect(await b.hub.resume(info, fresh)).toBe(true);
		expect(await c.hub.resume(info, fresh)).toBe(false);
		expect(await c.hub.discard(info)).toBe(false);
		expect(c.sockets).toEqual([]);
		expect(db.record.info.ticket).not.toBe(info.ticket);
	} finally {
		b.close();
		c.close();
	}
	const d = await db.boot();
	try {
		expect(await d.hub.discard(d.hub.recoverable[0])).toBe(true);
		expect(db.record).toBeNull();
		expect(d.hub.recoverable).toHaveLength(0);
		expect(d.sockets).toEqual([]);
	} finally {
		d.close();
	}
});

test('a lost final history write is recoverable without any model call', async () => {
	const db = database(),
		a = await db.work();
	db.failReport = true;
	a.sockets[2].finish('work done');
	await tick();
	a.sockets[3].finish('{"passed":true,"summary":"ok"}');
	await tick();
	a.sockets[4].finish('the only report');
	await tick();
	expect(db.record.info.finalizing).toBe(true);
	await until(() => !db.locked);
	a.close();
	db.failReport = false;
	db.disabled = true;
	const b = await db.boot();
	try {
		expect(await b.hub.resume(b.hub.recoverable[0], { ...fresh, url: '' })).toBe(true);
		await tick();
		await b.hub.refresh();
		expect(db.reports).toHaveLength(1);
		expect(db.reports[0].content).toContain('the only report');
		expect(b.sockets).toHaveLength(0);
		expect(db.record).toBeNull();
	} finally {
		b.close();
	}
});

test('a checkpoint write failure cannot dispatch an unrecorded action or corrupt the last durable checkpoint', async () => {
	const db = database(),
		a = await db.work();
	const previous = copy(db.record);
	db.failSave = true;
	a.sockets[2].write('w', 'data');
	await until(() => a.sockets[2].sent.length > 1);
	expect(db.writes).toHaveLength(0);
	a.sockets[2].finish('should not pass');
	await tick();
	await a.hub.refresh();
	expect(db.record).toEqual(previous);
	expect(db.reports).toHaveLength(0);
	expect(db.locked).toBe(false);
	a.close();
});

test('a delayed discovery cannot bring back an explicitly discarded recovery row', async () => {
	const db = database(),
		a = await db.work();
	a.close();
	const hub = new TeamHub(() => {}, new EventTarget());
	let release,
		block = false;
	hub.connect(async cmd => {
		if (cmd === 'team_host_list') return { local: 'local', hosts: [] };
		if (cmd === 'team_checkpoint_list') {
			const seen = db.record ? [copy(db.record.info)] : [];
			if (block) await new Promise(resolve => (release = resolve));
			return seen;
		}
		if (cmd === 'team_checkpoint_discard') {
			db.record = null;
			return;
		}
	});
	try {
		await hub.refresh();
		block = true;
		const pending = hub.refresh();
		await tick();
		expect(await hub.discard(hub.recoverable[0])).toBe(true);
		release();
		await pending;
		expect(hub.recoverable).toHaveLength(0);
	} finally {
		hub.dispose();
	}
});

test('an in-place recovery issues a fresh control generation even when the clock moves backwards', async () => {
	const db = database(),
		a = await db.work();
	const savedNow = Date.now;
	try {
		db.failSave = true;
		a.sockets[2].finish('not persisted');
		await tick();
		await a.hub.refresh();
		expect(a.hub.recoverable).toHaveLength(1);
		const old = a.hub.active.item;
		expect(a.errors.join(' ')).toContain('恢复');
		Date.now = () => old.revision - 100;
		db.failSave = false;
		expect(await a.hub.resume(a.hub.recoverable[0], fresh)).toBe(true);
		await tick();
		await a.hub.refresh();
		expect(a.hub.active.item.epoch).toBeGreaterThan(old.epoch);
		expect(a.hub.active.item.revision).toBeGreaterThan(old.revision);
		expect(a.hub.state.busy).toBe(true);
		expect(a.sockets[3].sent[0].sidex_team_role).toBe('worker');
	} finally {
		Date.now = savedNow;
		a.close();
	}
});

test('saving an offline partial result cannot retry a worker with old grants or a stale endpoint', async () => {
	const db = database(),
		first = await db.work();
	db.failReport = true;
	first.sockets[2].emit({ type: 'error', error: 'incomplete work' });
	await until(() => first.sockets.length === 4);
	first.sockets[3].finish('partial');
	await until(() => db.record.info.finalizing);
	first.close();
	const copyOnDisk = copy(db.record);
	const freshDB = database();
	freshDB.record = copyOnDisk;
	const second = await freshDB.boot();
	try {
		expect(
			await second.hub.resume(second.hub.recoverable[0], { ...fresh, mode: 'ask', permission: 'plan_only', url: '' })
		).toBe(true);
		await tick();
		await second.hub.refresh();
		second.hub.select('session');
		expect(second.hub.state.snapshot.retryable).toBe(false);
		second.hub.retry('pending');
		await tick();
		expect(second.sockets).toEqual([]);
		expect(freshDB.reports).toHaveLength(1);
	} finally {
		second.close();
	}
});

test('failure to save the initial checkpoint cannot launch any model', async () => {
	const db = database(),
		a = await db.boot();
	db.failSave = true;
	try {
		await expect(a.hub.start('session', options, 'hello')).rejects.toThrow();
		await tick();
		expect(a.sockets).toHaveLength(0);
		expect(a.hub.running).toHaveLength(0);
		expect(db.locked).toBe(false);
	} finally {
		a.close();
	}
});
