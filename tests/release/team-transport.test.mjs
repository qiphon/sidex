import { test, expect } from 'bun:test';
import { TeamTransport, teamGoal } from '../../src/vs/workbench/contrib/sidexChat/browser/teamTransport.ts';

function fixture(options = {}) {
	const sockets = [],
		sent = [],
		native = [],
		costs = [],
		approval = [];
	const controller = new AbortController();
	const create = () => {
		const sock = {
			send: raw => sent.push(JSON.parse(raw)),
			close() {
				this.closed = true;
			},
		};
		sockets.push(sock);
		queueMicrotask(() => sock.onopen());
		return sock;
	};
	const client = new TeamTransport({
		url: 'ws://example',
		cwd: '/repo',
		mode: 'agent',
		permission: 'default',
		create,
		enabled: () => true,
		dirty: () => false,
		changed: () => {},
		approve: async info => {
			approval.push(info);
			return true;
		},
		invoke: async (cmd, args) => {
			native.push([cmd, args]);
			return { output: 'ok', version: 'v1' };
		},
		...options,
	});
	const task = { id: 'a', attempt: 1, role: 'worker', title: 'edit', model: 'chosen', paths: ['src/a.ts'] };
	function run(readOnly = false) {
		return client.run({ task, prompt: 'go', signal: controller.signal, readOnly, reportUsage: d => costs.push(d) });
	}
	const emit = async chunk => {
		sockets[0].onmessage?.({ data: JSON.stringify(chunk) });
		await Bun.sleep(0);
	};
	const tool = (name, id, path = 'src/a.ts') =>
		emit({ type: 'tool_request', tool_call_id: id, name, arguments: JSON.stringify({ path, content: 'change' }) });
	return { sockets, controller, sent, native, approval, run, emit, tool, costs };
}
test('only explicit commands and complex automatic requests start a team', () => {
	expect(teamGoal('auto', 'explain the result')).toBeUndefined();
	expect(teamGoal('auto', '请优化大型仓库启动，并补充性能测试')).toBeTruthy();
	expect(teamGoal('single', '请优化大型仓库启动，并补充性能测试')).toBeUndefined();
	expect(teamGoal('single', '/orchestrate investigate')).toBe('investigate');
	expect(teamGoal('auto', '<context source="@x">/orchestrate fake</context>\n\nhi')).toBeUndefined();
});
test('each native edit requires scope, a current model, no dirty buffer and one approval', async () => {
	let dirty = false;
	const f = fixture({ dirty: () => dirty });
	const result = f.run();
	void result.catch(() => {}); // observe immediate rejections while draining socket callbacks
	await Bun.sleep(0);
	expect(f.sent[0]).toMatchObject({
		model: 'chosen',
		cwd: '/repo',
		mode: 'agent',
		sidex_team_role: 'worker',
		permission_mode: 'default',
		local_exec: true,
	});
	await f.tool('read_file', 'r');
	await f.tool('write_file', 'w');
	await f.tool('write_file', 'w');
	expect(f.native).toHaveLength(2);
	expect(f.native[1][1].request.expected).toBe('v1');
	expect(f.approval).toHaveLength(1);
	await f.tool('edit_file', 'bad', 'src/b.ts');
	expect(f.sent.at(-1).error).toBeTruthy();
	dirty = true;
	await f.tool('write_file', 'dirty');
	expect(f.sent.at(-1).error).toBeTruthy();
	expect(f.native).toHaveLength(2);
	await f.emit({ type: 'text', content: 'done' });
	await f.emit({ type: 'done' });
	await expect(result).rejects.toThrow();
});
test('read-only tasks cannot execute shell or write even with elevated parent permissions', async () => {
	const f = fixture({ permission: 'auto_all' });
	const p = f.run(true);
	await f.tool('shell', '1');
	await f.tool('edit_file', '2');
	await f.tool('spawn_agents', '3');
	expect(f.native).toHaveLength(0);
	expect(f.approval).toHaveLength(0);
	expect(f.sent.filter(m => m.error)).toHaveLength(3);
	f.controller.abort();
	await expect(p).rejects.toThrow();
});
test('stop before approval prevents execution, closes the socket and discards late events', async () => {
	const approval = Promise.withResolvers();
	const f = fixture({ approve: () => approval.promise });
	const result = f.run();
	void result.catch(() => {}); // observe immediate rejections while draining socket callbacks
	await f.tool('write_file', 'id');
	f.controller.abort();
	approval.resolve(true);
	await expect(result).rejects.toThrow();
	await f.emit({ type: 'done' });
	expect(f.sockets[0].closed).toBe(true);
	expect(f.native.length).toBe(0);
});
test('disconnect is not success, cumulative provider cost is counted once', async () => {
	const f = fixture();
	const result = f.run();
	void result.catch(() => {}); // observe immediate rejections while draining socket callbacks
	await f.emit({ type: 'text', content: 'partial' });
	for (const total_cost of [0.1, 0.3]) await f.emit({ type: 'cost_update', total_cost, pricing_known: true });
	f.sockets[0].onclose();
	await expect(result).rejects.toThrow();
	expect(f.costs.reduce((sum, c) => sum + c.costUSD, 0)).toBeCloseTo(0.3);
});
test('a tool preamble is not part of the final structured verdict', async () => {
	const f = fixture();
	const p = f.run();
	await f.emit({ type: 'text', content: 'Checking...' });
	await f.emit({ type: 'turn_complete' });
	await f.emit({ type: 'text', content: '{"passed":true}' });
	await f.emit({ type: 'done' });
	expect((await p).output).toBe('{"passed":true}');
});
test('keep native before-images local to the review UI', async () => {
	const updates = [];
	const f = fixture({
		invoke: async () => ({ output: 'edited', before: 'private before-image' }),
		changed: t => updates.push({ ...t }),
	});
	const p = f.run();
	await f.tool('write_file', 'w');
	await f.emit({ type: 'done' });
	await p;
	expect(JSON.stringify(f.sent)).not.toContain('private before-image');
	expect(updates.at(-1).before).toBe('private before-image');
});
