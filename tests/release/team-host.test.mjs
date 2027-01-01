import { expect, test } from 'bun:test';
import { TeamHub } from '../../src/vs/workbench/contrib/sidexChat/browser/teamHub.ts';

const wait = () => Bun.sleep(4);
const options = {
	root: '/project',
	cwd: '/project',
	mode: 'agent',
	permission: 'default',
	model: 'provider/a',
	url: 'ws://model',
	concurrency: 2,
	budgetUSD: 0,
	isolated: false,
	enabled: () => true,
};
async function fixture() {
	const { TeamHost } = await import('../../src/vs/workbench/contrib/sidexChat/browser/teamHost.ts');
	const sockets = [],
		saved = [],
		busy = [],
		tools = [],
		locked = new Set(),
		clients = [],
		events = [],
		requests = [];
	const disk = new Map();
	const storage = { getItem: key => disk.get(key) ?? null, setItem: (key, value) => disk.set(key, value) };
	let enabled = ['provider/a'],
		hosts = ['A'];
	function socket() {
		const s = {
			send(raw) {
				(s.sent ??= []).push(JSON.parse(raw));
			},
			close() {
				s.closed = true;
			},
			emit(data) {
				s.onmessage({ data: JSON.stringify(data) });
			},
			finish(content) {
				s.emit({ type: 'text', content });
				s.emit({ type: 'done' });
			},
		};
		sockets.push(s);
		queueMicrotask(() => s.onopen());
		return s;
	}
	const native = async (cmd, args) => {
		switch (cmd) {
			case 'team_host_busy':
				busy.push(args.busy);
				return;
			case 'team_host_claim':
				if (locked.has(args.session)) return false;
				locked.add(args.session);
				return true;
			case 'team_host_release':
				locked.delete(args.session);
				return;
			case 'settings_get':
				return args.section === 'sidex.models.enabled' ? JSON.stringify(enabled) : null;
			case 'session_save_message':
				saved.push(args);
				return;
			case 'agent_team_tool':
				tools.push(args);
				return { output: 'applied', before: 'local baseline' };
		}
	};
	const host = new TeamHost(native, storage, socket);
	async function client(id) {
		const hub = new TeamHub((...e) => events.push([id, ...e]), new EventTarget());
		clients.push(hub);
		hub.connect(async (cmd, args) => {
			if (cmd === 'team_host_list') return { local: id, hosts, editors: ['A', 'B', 'C'] };
			if (cmd === 'team_host_call') {
				expect(args.host).toBe('A');
				const request = structuredClone(args.request);
				requests.push(request);
				return structuredClone(await host.receive(id, request));
			}
			throw Error(cmd);
		});
		await hub.refresh();
		return hub;
	}
	const a = await client('A');
	await a.start('first', options, 'secret original prompt', 'test task');
	await wait();
	expect(busy[0]).toBe(true);
	expect(sockets.length).toBe(1);
	const plan = () =>
		sockets[0].finish(
			JSON.stringify({
				tasks: [
					{ id: 'one', title: 'Code', goal: 'Add helper', paths: ['a.ts'] },
					{ id: 'two', title: 'Check', goal: 'Check helper', paths: [] },
				],
			})
		);
	return {
		a,
		host,
		sockets,
		client,
		events,
		requests,
		saved,
		busy,
		tools,
		plan,
		locked,
		disk,
		disable: () => (enabled = []),
		crash: () => (hosts = []),
		dispose: () => clients.forEach(c => c.dispose()),
	};
}
test('takeover rotates authority, preserves pending approval and survives destruction of the sender', async () => {
	const f = await fixture();
	try {
		f.plan();
		await wait();
		const [planner, worker, check] = f.sockets;
		expect(planner.closed).toBe(true);
		worker.emit({
			type: 'tool_request',
			name: 'write_file',
			tool_call_id: 'w',
			arguments: JSON.stringify({ path: 'a.ts', content: 'private tool data' }),
		});
		await f.a.refresh();
		const stale = f.a.state.approvals[0];
		const b = await f.client('B'),
			c = await f.client('C');
		expect(b.running).toHaveLength(1);
		expect(b.running[0]).toMatchObject({ root: '/project', title: 'test task', pending: 1, isOwner: false });
		expect(JSON.stringify(b.running)).not.toContain('private tool data');
		const { session, turn } = b.running[0];
		expect(await b.takeOver(session, turn)).toBe(true);
		expect(await c.takeOver(session, turn)).toBe(false);
		b.select(session);
		await b.refresh();
		expect(b.state.approvals[0].detail).toContain('private tool data');
		stale.decide(true);
		f.a.active.cancel();
		await wait();
		await f.a.refresh();
		expect(f.a.state.controlled).toBe(false);
		expect(f.tools).toHaveLength(0);
		f.a.dispose();
		expect(worker.closed).toBeFalsy();
		const approval = b.state.approvals[0];
		approval.decide(true);
		approval.decide(true);
		await wait();
		expect(f.tools).toHaveLength(1);
		check.finish('checked');
		worker.finish('done');
		await wait();
		f.sockets[3].finish('{"passed":true,"summary":"verified"}');
		await wait();
		f.sockets[4].finish('joined');
		await wait();
		await b.refresh();
		await b.refresh();
		expect(b.running).toHaveLength(0);
		expect(b.state.snapshot.status).toBe('completed');
		expect(await b.active.original('a.ts')).toBe('local baseline');
		expect(f.sockets).toHaveLength(5);
		expect(f.saved).toHaveLength(1);
		expect(f.saved[0]).toMatchObject({ sessionId: 'first', role: 'assistant' });
		expect(f.saved[0].content).toContain('joined');
		expect(f.events.filter(e => e[0] === 'B')).toHaveLength(1);
		expect(JSON.stringify([...f.disk.values()])).not.toContain('secret original prompt');
		expect(f.busy.at(-1)).toBe(false);
		expect(f.locked.size).toBe(0);
	} finally {
		f.dispose();
	}
});
test('all live rounds survive closing the last UI, can be reclaimed separately, and never restart the planner', async () => {
	const f = await fixture();
	try {
		await f.a.start('second', { ...options, cwd: '/b', root: '/b' }, 'other', 'another');
		f.a.dispose();
		await wait();
		const b = await f.client('B');
		expect(b.running.map(r => r.session).sort()).toEqual(['first', 'second']);
		const r = b.running.find(x => x.session === 'second');
		expect(await b.takeOver(r.session, 'wrong-round')).toBe(false);
		expect(await b.takeOver(r.session, r.turn)).toBe(true);
		b.select(r.session);
		b.active.cancel();
		await wait();
		await b.refresh();
		expect(b.running.map(r => r.session)).toEqual(['first']);
		expect(f.sockets[1].closed).toBe(true);
		expect(f.sockets[0].closed).toBeFalsy();
		expect(f.busy.at(-1)).toBe(true);
		expect(f.sockets.length).toBe(2);
	} finally {
		f.dispose();
	}
});
test('host rechecks enabled models, persists one terminal result and rejects stale controls', async () => {
	const f = await fixture();
	try {
		f.disable();
		f.plan();
		await wait();
		await f.a.refresh();
		expect(f.sockets).toHaveLength(1);
		expect(f.saved).toHaveLength(1);
		expect(f.a.state.busy).toBe(false);
		expect(f.a.state.snapshot.status).not.toBe('completed');
	} finally {
		f.dispose();
	}
});
test('missing host marks a known live task interrupted without replay', async () => {
	const f = await fixture();
	try {
		f.crash();
		await f.a.refresh();
		await f.a.refresh();
		expect(f.a.running).toHaveLength(0);
		expect(f.a.state.snapshot.status).toBe('failed');
		expect(f.a.state.busy).toBe(false);
		expect(f.sockets).toHaveLength(1);
		expect(f.tools).toHaveLength(0);
	} finally {
		f.dispose();
	}
});
test('the former controller receives the same result once, without authorizing a stale action', async () => {
	const f = await fixture();
	try {
		f.plan();
		await wait();
		f.sockets[1].emit({
			type: 'tool_request',
			name: 'write_file',
			tool_call_id: 'w',
			arguments: JSON.stringify({ path: 'a.ts', content: 'private tool data' }),
		});
		await f.a.refresh();
		const old = f.a.state.approvals[0];
		const b = await f.client('B');
		const r = b.running[0];
		expect(await b.takeOver(r.session, r.turn)).toBe(true);
		b.select(r.session);
		expect(await old.decide(false)).toBe(false);
		expect(await b.state.approvals[0].decide(true)).toBe(true);
		await wait();
		f.sockets[1].finish('complete');
		f.sockets[2].finish('complete');
		await wait();
		f.sockets[3].finish('{"passed":true,"summary":"verified"}');
		await wait();
		f.sockets[4].finish('common result');
		await wait();
		await b.refresh();
		await f.a.refresh();
		await f.a.refresh();
		expect(f.events.map(([id]) => id).sort()).toEqual(['A', 'B']);
		expect(new Set(f.events.map(e => e[4])).size).toBe(1);
		expect(f.saved).toHaveLength(1);
		expect(f.tools).toHaveLength(1);
	} finally {
		f.dispose();
	}
});
test('a claimed session cannot be started again before the current controller finishes', async () => {
	const f = await fixture();
	try {
		await expect(f.a.start('first', options, 'race', 'no')).rejects.toThrow();
		expect(f.sockets).toHaveLength(1);
		expect(f.a.running).toHaveLength(1);
		f.a.active.cancel();
		await wait();
		expect(f.locked.size).toBe(0);
	} finally {
		f.dispose();
	}
});
test('bursts of completions cannot leave ghost tasks when the host trims its diff cache', async () => {
	const f = await fixture();
	try {
		const ids = ['first'];
		for (let i = 0; i < 7; i++) {
			ids.push('simultaneous-' + i);
			await f.a.start(ids.at(-1), options, 'parallel');
		}
		const b = await f.client('B');
		expect(b.running).toHaveLength(ids.length);
		await wait();
		for (const socket of f.sockets) socket.finish('invalid plan');
		await wait();
		await b.refresh();
		expect(f.saved).toHaveLength(ids.length);
		expect(b.running).toEqual([]);
		await f.a.refresh();
		expect(f.a.running).toEqual([]);
		expect(f.events.filter(e => e[0] === 'A')).toHaveLength(ids.length);
	} finally {
		f.dispose();
	}
});
