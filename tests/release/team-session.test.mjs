import { test, expect } from 'bun:test';
import { TeamSession, restoreTeam } from '../../src/vs/workbench/contrib/sidexChat/browser/teamSession.ts';
test('restore an interrupted round without replaying commands, approvals or original prompts', () => {
	const saved = new Map();
	const storage = { setItem: (k, v) => saved.set(k, v), getItem: k => saved.get(k) ?? null };
	const round = new TeamSession(
		'sid1',
		{
			cwd: '/a',
			isolated: false,
			model: 'test',
			url: 'ws://test',
			mode: 'agent',
			permission: 'default',
			enabled: () => true,
			dirty: () => false,
			storage,
			invoke: async () => {},
			create: () => ({ close() {} }),
		},
		() => {}
	);
	const run = round.start('private-code-secret');
	expect(round.state.busy).toBe(true);
	expect(JSON.stringify([...saved.values()])).not.toContain('private-code-secret');
	expect(restoreTeam(storage, 'sid1', '/b')).toBeUndefined();
	const restored = restoreTeam(storage, 'sid1', '/a');
	expect(restored.busy).toBe(false);
	expect(restored.restored).toBe(true);
	expect(restored.snapshot.status).toBe('failed');
	expect(restored.approvals).toEqual([]);
	round.cancel();
	return run.then(() => expect(round.state.snapshot.status).toBe('cancelled'));
});

import { TeamHub } from '../../src/vs/workbench/contrib/sidexChat/browser/teamHub.ts';
test('a background failure remains reachable until selected', async () => {
	const target = new EventTarget();
	let status;
	target.addEventListener('sidex-team-status', e => (status = e.detail));
	const hub = new TeamHub(() => {}, target);
	try {
		let socket;
		hub.start(
			'first',
			{ cwd: '/a', model: 'test', url: 'ws://test', enabled: () => true, create: () => (socket = { close() {} }) },
			'job'
		);
		hub.select('other');
		await Bun.sleep(1);
		socket.onerror();
		await Bun.sleep(5);
		expect(hub.background.map(r => r.session)).toEqual(['first']);
		expect(status.failed).toBe(true);
		hub.select('first');
		hub.select('other');
		expect(hub.background).toHaveLength(0);
	} finally {
		hub.dispose();
	}
});
