import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Exercise real service transitions without constructing the workbench or a network connection.
const source = ts.createSourceFile(
	'service.ts',
	readFileSync('src/vs/workbench/contrib/sidexChat/browser/sidexChatService.ts', 'utf8'),
	ts.ScriptTarget.Latest
);
const members = source.statements
	.find(s => ts.isClassDeclaration(s) && s.name.text === 'SidexChatService')
	.members.filter(m => !ts.isConstructorDeclaration(m))
	.map(m => m.getText(source));
const compiled = ts.transpileModule(
	'class SidexChatService { _register(value) {return value;}\n' + members.join('\n') + '\n}',
	{ compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;
const fixture = new Function(
	'globalThis',
	'TeamHub',
	'Emitter',
	'LocalToolExecutor',
	'TimeoutTimer',
	'LOCAL_TOOLS_SUPPORTED',
	'resolveServerEndpoint',
	'localStorage',
	compiled + ';return SidexChatService;'
);

class Hub {
	background = [];
	constructor(finish) {
		this.finish = finish;
	}
	start(id) {
		this.id = id;
		this.state = { busy: true, files: [] };
	}
	select() {
		this.state = undefined;
	}
	remove() {}
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function harness(intercept) {
	const calls = [];
	const invoke = async (name, args) => {
		calls.push({ name, ...args });
		return intercept?.(name, args) ?? [];
	};
	const Chat = fixture(
		{ __TAURI_INVOKE__: invoke },
		Hub,
		class {
			fire() {}
		},
		class {},
		class {},
		() => false,
		async () => ({ running: true }),
		{}
	);
	const sockets = [];
	const chat = Object.assign(new Chat(), {
		connect() {
			const socket = {
				sent: [],
				send(m) {
					this.sent.push(JSON.parse(m));
				},
				close() {
					this.closed = true;
				}
			};
			sockets.push(socket);
			this._ws = socket;
			this._connectionState = 'connected';
		},
		_gatherWorkspaceContext: () => ({ cwd: '/app', openFiles: [] }),
		_buildRecentEditContext: () => '',
		_buildStreamUrl: () => 'ws://local.invalid',
		configurationService: { getValue: () => false },
		_serverModel: 'test',
		_availableModels: [{ id: 'test' }]
	});
	Object.defineProperty(chat, 'workspacePath', { value: '/app', configurable: true });
	chat.connect();
	return { chat, calls, sockets, saves: () => calls.filter(c => c.name === 'session_save_message') };
}

test('pending creation cannot retarget a user or assistant save or mark a new session ready', async () => {
	const a = Promise.withResolvers(),
		b = Promise.withResolvers();
	const { chat, saves } = harness((name, args) => {
		if (name === 'session_create') return args.title === 'A' ? a.promise : b.promise;
	});
	chat._enqueueUserMessage('A');
	const first = chat.sessionId;
	chat.teams.finish(first, 'reply-A');
	chat.clearMessages();
	chat._enqueueUserMessage('B');
	const second = chat.sessionId;
	a.resolve();
	await tick();
	chat.teams.finish(second, 'reply-B');
	await tick();
	expect(saves().map(m => [m.sessionId, m.content])).toEqual([
		[first, 'A'],
		[first, 'reply-A']
	]);
	b.resolve();
	await tick();
	expect(
		saves()
			.slice(2)
			.map(m => [m.sessionId, m.content])
	).toEqual([
		[second, 'B'],
		[second, 'reply-B']
	]);
	expect(new Set(saves().map(m => m.id)).size).toBe(4);
});

test('background result waits for creation and the user prompt, and resume waits for pending saves', async () => {
	const creation = Promise.withResolvers();
	const { chat, saves } = harness(name => {
		if (name === 'session_create') return creation.promise;
		if (name === 'session_load') return saves().map(m => ({ ...m, created_at: 42 }));
	});
	await chat.sendTeam('A', '', { concurrency: 2 });
	const first = chat.sessionId;
	chat.clearMessages();
	chat.teams.finish(first, 'reply-A');
	const resume = chat.loadSessionAsync(first);
	await tick();
	expect(saves()).toEqual([]);
	creation.resolve();
	await resume;
	expect(chat.messages.map(m => m.content)).toEqual(['A', 'reply-A']);
});

test('team turns do not allocate a global checkpoint', async () => {
	const { chat, calls } = harness();
	expect(await chat.sendTeam('implement', '', { concurrency: 2 })).toBe(true);
	expect(chat.messages[0].content).toBe('implement');
	expect(chat.messages[0].checkpointLabel).toBeUndefined();
	expect(calls.some(c => c.name === 'checkpoint_create')).toBe(false);
});

for (const target of ['clear', 'load']) {
	test(
		'retire a completed solo connection on ' + target + ' and retain its server ID only for that history',
		async () => {
			const { chat, sockets } = harness();
			chat.sendMessage('A');
			const first = chat.sessionId;
			chat._handleChunk({ type: 'session', content: 'server-A' });
			chat._handleChunk({ type: 'done' });
			if (target === 'clear') chat.clearMessages();
			else await chat.loadSessionAsync('B');
			expect(sockets[0].closed).toBe(true);
			chat.sendMessage('next');
			expect(sockets[1].sent[0].session_id).not.toBe('server-A');
			chat._handleChunk({ type: 'done' });
			await chat.loadSessionAsync(first);
			chat.sendMessage('continue');
			expect(sockets[2].sent[0].session_id).toBe('server-A');
		}
	);
}

for (const busy of ['foreground', 'background', 'idle']) {
	test('guard checkpoint rollback when ' + busy, () => {
		const { chat, calls } = harness();
		chat._enqueueUserMessage('old');
		chat._messages.push({ role: 'assistant', content: 'result' });
		if (busy === 'foreground') chat._setStreaming(true);
		if (busy === 'background') chat.teams.background.push({ state: { busy: true } });
		chat.revertToMessage(0);
		expect(calls.some(c => c.name === 'checkpoint_rollback')).toBe(busy === 'idle');
		expect(chat.messages.length).toBe(busy === 'idle' ? 1 : 2);
		expect(chat.isStreaming).toBe(busy === 'foreground');
	});
}

test('a late session load cannot replace an active new turn', async () => {
	const loading = Promise.withResolvers();
	const { chat } = harness(name => (name === 'session_load' ? loading.promise : undefined));
	const pending = chat.loadSessionAsync('old');
	await tick();
	chat.sendMessage('new');
	loading.resolve([]);
	await pending;
	expect(chat.messages.map(m => m.content)).toEqual(['new']);
	expect(chat.isStreaming).toBe(true);
});

test('a background result arriving while history is in flight appears once in the resumed session', async () => {
	const stale = Promise.withResolvers();
	let reads = 0;
	const { chat, saves } = harness(name => {
		if (name === 'session_load') return reads++ === 0 ? stale.promise : saves().map(m => ({ ...m, created_at: 42 }));
	});
	await chat.sendTeam('A', '', { concurrency: 2 });
	const first = chat.sessionId;
	await tick();
	chat.clearMessages();
	const resume = chat.loadSessionAsync(first);
	await tick();
	chat.teams.finish(first, 'reply-A');
	await tick();
	stale.resolve([{ role: 'user', content: 'A', created_at: 42 }]);
	await resume;
	expect(chat.messages.map(m => m.content)).toEqual(['A', 'reply-A']);
});

test('persist solo chats with an empty workspace string when no folder is open', () => {
	const { chat, calls } = harness();
	Object.defineProperty(chat, 'workspacePath', { value: null });
	chat._enqueueUserMessage('hello');
	expect(calls.find(c => c.name === 'session_create').workspace).toBe('');
});

test('unread background results do not hold the rollback lock', () => {
	const { chat, calls } = harness();
	chat._enqueueUserMessage('old');
	chat.teams.background.push({ state: { busy: false } });
	chat.revertToMessage(0);
	expect(calls.some(c => c.name === 'checkpoint_rollback')).toBe(true);
});

function hosted(intercept) {
	const fixture = harness(intercept);
	const { chat } = fixture;
	const advertised = { session: 'other', turn: 'round-1', active: false, root: '/other', isOwner: false };
	const started = [];
	const events = [];
	chat._onDidReceiveChunk.fire = event => events.push(event);
	chat.notificationService = { info: content => events.push({ type: 'notice', content }) };
	Object.assign(chat.teams, {
		hosted: true,
		running: [advertised],
		async refresh() {},
		async takeOver(session, turn) {
			if (session !== advertised.session || turn !== advertised.turn) {
				return false;
			}
			advertised.isOwner = true;
			return true;
		},
		select(session) {
			advertised.active = session === advertised.session;
			this.state =
				session === advertised.session
					? {
							root: advertised.root,
							busy: this.running.includes(advertised),
							controlled: advertised.isOwner,
							files: []
						}
					: undefined;
		},
		async start(...args) {
			started.push(args);
			this.state = { root: args[1].root, busy: true, files: [] };
		}
	});
	return { ...fixture, advertised, started, events };
}

test('hosted prompt is durable before dispatch, private context is absent from its public title', async () => {
	const write = Promise.withResolvers();
	const { chat, started } = hosted(name => (name === 'session_save_message' ? write.promise : undefined));
	const send = chat.sendTeam('<context source="@example">sensitive</context>\n\nreview', 'sensitive comment', {});
	await tick();
	expect(started).toEqual([]);
	write.resolve();
	expect(await send).toBe(true);
	expect(started).toHaveLength(1);
	expect(started[0][0]).toBe(chat.sessionId);
	expect(started[0][2]).toContain('sensitive comment');
	expect(started[0][3]).toBeTruthy();
	expect(started[0][3]).not.toContain('sensitive');
});

test('failed chat persistence cannot dispatch an orphaned hosted task, retry persists before starting', async () => {
	let reject = true;
	const { chat, started, saves } = hosted(name => {
		if (reject && name === 'session_save_message') {
			throw new Error('disk error');
		}
	});
	expect(await chat.sendTeam('a short title\nprivate code', '', {})).toBe(false);
	expect(started).toEqual([]);
	expect(chat.isStreaming).toBe(false);
	reject = false;
	expect(await chat.sendTeam('a short title\nprivate code', '', {})).toBe(true);
	expect(saves()).toHaveLength(2);
	expect(saves()[1].id).toBe(saves()[0].id);
	expect(started[0][3]).toBe('a short title');
	expect(chat.messages).toHaveLength(1);
});

test('switching session during the prompt write cannot start a stale turn', async () => {
	const write = Promise.withResolvers();
	const { chat, started } = hosted(name => (name === 'session_save_message' ? write.promise : undefined));
	const pending = chat.sendTeam('A', '', {});
	await tick();
	chat.clearMessages();
	write.resolve();
	expect(await pending).toBe(false);
	expect(started).toEqual([]);
});

test('an unsuccessful hosted start unlocks the composer and keeps the same prompt retryable', async () => {
	const { chat, saves } = hosted();
	const response = Promise.withResolvers();
	chat.teams.start = () => response.promise;
	const pending = chat.sendTeam('goal', '', {});
	await tick();
	expect(chat.isStreaming).toBe(true);
	response.reject(Error('host unavailable'));
	expect(await pending).toBe(false);
	expect(chat.isStreaming).toBe(false);
	chat.teams.start = async () => {};
	expect(await chat.sendTeam('goal', '', {})).toBe(true);
	expect(saves()).toHaveLength(1);
});

test('a result saved by the host appears once without browser re-persistence', async () => {
	const { chat, saves } = hosted();
	await chat.sendTeam('A', '', {});
	chat.teams.state.busy = false;
	chat.teams.finish(chat.sessionId, 'done', true);
	chat.teams.finish(chat.sessionId, 'done', true);
	chat._persistAllUnpersistedAssistantMessages();
	await tick();
	expect(chat.messages.map(m => m.content)).toEqual(['A', 'done']);
	expect(saves().map(m => m.content)).toEqual(['A']);
	expect(chat.isStreaming).toBe(false);
});

test('a remote completion invalidates an in-flight history read without writing again', async () => {
	const old = Promise.withResolvers();
	let reads = 0;
	const { chat, saves } = hosted(name => {
		if (name === 'session_load')
			return reads++ ? [{ role: 'assistant', content: 'completed', created_at: 4 }] : old.promise;
	});
	const load = chat.loadSessionAsync('other');
	await tick();
	chat.teams.finish('other', 'completed', true);
	old.resolve([]);
	await load;
	expect(saves()).toHaveLength(0);
	expect(chat.messages.map(m => m.content)).toEqual(['completed']);
});

test('ownership must be acquired before loading and a live solo turn is never disconnected to claim a task', async () => {
	const { chat, calls, sockets } = hosted();
	expect(await chat.takeOverTeam('other', 'stale')).toBe(false);
	chat.sendMessage('local');
	expect(await chat.takeOverTeam('other', 'round-1')).toBe(false);
	expect(sockets[0].closed).not.toBe(true);
	expect(calls.some(c => c.name === 'session_load')).toBe(false);
});

for (const mode of ['team', 'solo']) {
	test(mode + ' followups on foreign history start a clean local session after a transfer', async () => {
		const { chat, started, saves, events } = hosted(name =>
			name === 'session_load' ? [{ role: 'user', content: 'foreign content', created_at: 100 }] : undefined
		);
		expect(await chat.takeOverTeam('other', 'round-1')).toBe(true);
		expect(chat.sessionId).toBe('other');
		expect(chat.teams.state.controlled).toBe(true);
		expect(chat.isStreaming).toBe(true);
		chat.teams.running = [];
		chat.teams.state.busy = false;
		chat.teams.finish('other', 'foreign done', true);
		if (mode === 'team') {
			expect(await chat.sendTeam('local', '', {})).toBe(true);
			expect(started[0][2]).not.toContain('foreign');
		} else {
			chat.sendMessage('local');
		}
		await tick();
		expect(chat.sessionId).not.toBe('other');
		expect(chat.messages.map(m => m.content)).toEqual(['local']);
		expect(saves().map(s => s.sessionId)).toEqual([chat.sessionId]);
		expect(events.some(e => e.type === 'notice')).toBe(true);
	});
}

test('active remote tasks block history deletion and rollback even if not present in local background', async () => {
	const { chat, calls } = hosted();
	chat._enqueueUserMessage('A');
	chat.revertToMessage(0);
	await chat.deleteSession('other');
	expect(calls.some(c => c.name === 'session_delete' || c.name === 'checkpoint_rollback')).toBe(false);
	chat.teams.running = [];
	await chat.deleteSession('other');
	expect(calls.filter(c => c.name === 'session_delete')).toHaveLength(1);
});

test('host notification uses database message identity, preserving distinct retries with identical text', async () => {
	const { chat, saves } = hosted(name =>
		name === 'session_load' ? [{ id: 'result-1', role: 'assistant', content: 'done', created_at: 1 }] : undefined
	);
	await chat.loadSessionAsync('other');
	chat.teams.finish('other', 'done', true, 'result-1');
	chat.teams.finish('other', 'done', true, 'result-2');
	chat.teams.finish('other', 'done', true, 'result-2');
	await tick();
	expect(saves()).toHaveLength(0);
	expect(chat.messages.map(m => m.content)).toEqual(['done', 'done']);
});

test('a lost claim cannot stop a remote operation from a stale window', async () => {
	const { chat } = hosted();
	await chat.loadSessionAsync('other');
	let cancelled = false;
	chat.teams.active = { cancel: () => (cancelled = true) };
	chat.stopStreaming();
	expect(cancelled).toBe(false);
	expect(chat.isStreaming).toBe(true);
});

test('a newly hosted conversation does not expose attachment or review context in its history title', async () => {
	for (const [text, comments] of [
		['<attachments>private-image</attachments>\nhello', ''],
		['', '**Code comments** private']
	]) {
		const { chat, started, calls } = hosted();
		expect(await chat.sendTeam(text, comments, {})).toBe(true);
		const title = calls.find(c => c.name === 'session_create').title;
		expect(title).toBe(started[0][3]);
		expect(title).not.toContain('private');
	}
});

test('a delayed result must not release a newer solo request in the same conversation', async () => {
	const { chat, advertised } = hosted();
	advertised.root = '/app';
	chat.teams.running = [];
	await chat.loadSessionAsync('other');
	chat.sendMessage('solo');
	chat.teams.finish('other', 'completed', true, 'late-id');
	expect(chat.isStreaming).toBe(true);
});

test('failed team creation never writes orphan messages and can be retried', async () => {
	let fail = true;
	const { chat, started, saves } = hosted(name => {
		if (name === 'session_create' && fail) {
			throw new Error('database closed');
		}
	});
	expect(await chat.sendTeam('hello', '', {})).toBe(false);
	expect(saves()).toHaveLength(0);
	expect(started).toHaveLength(0);
	fail = false;
	expect(await chat.sendTeam('hello', '', {})).toBe(true);
	expect(saves()).toHaveLength(1);
	expect(started).toHaveLength(1);
});

test('host data arriving while preparing a new task cannot make its active turn look idle', async () => {
	const { chat } = hosted();
	chat.teams.refresh = async () => {
		chat.teams.state = { busy: true, controlled: false };
	};
	expect(await chat.sendTeam('local', '', {})).toBe(false);
	expect(chat.isStreaming).toBe(true);
});

test('the workspace switch notice survives replacement of the chat message pane', async () => {
	const { chat } = hosted();
	const visible = [];
	chat.notificationService = { info: text => visible.push(text) };
	chat.teams.running = [];
	await chat.loadSessionAsync('other');
	chat.sendMessage('new question');
	expect(visible).toHaveLength(1);
	expect(visible[0]).toContain('当前项目');
});

function interruptedChat() {
	const h = hosted(name =>
		name === 'session_load' ? [{ id: 'request', role: 'user', content: 'original request', created_at: 1 }] : undefined
	);
	const info = {
		session: 'other',
		turn: 'interrupted',
		ticket: 'pending-v2',
		root: '/app',
		models: ['test'],
		finalizing: false
	};
	const resumed = [];
	h.advertised.root = info.root;
	Object.assign(h.chat.teams, {
		running: [],
		recoverable: [info],
		async resume(item, options) {
			resumed.push([item, options]);
			this.recoverable = [];
			this.running = [h.advertised];
			return true;
		}
	});
	return { ...h, info, resumed };
}

test('resume keeps the saved user turn, uses today’s endpoint and permissions and never resubmits the prompt', async () => {
	const { chat, info, resumed, saves, started, sockets } = interruptedChat();
	chat._permissionMode = 'plan_only';
	chat.setMode('ask');
	expect(await chat.resumeTeam(info)).toBe(true);
	expect(resumed).toEqual([[info, { root: '/app', url: 'ws://local.invalid', permission: 'plan_only', mode: 'ask' }]]);
	expect(chat.sessionId).toBe(info.session);
	expect(chat.messages.map(m => m.content)).toEqual(['original request']);
	expect(chat.isStreaming).toBe(true);
	expect(started).toEqual([]);
	expect(saves()).toEqual([]);
	expect(sockets[0].sent).toEqual([]);
});

test('stale tickets, foreign projects and disabled models cannot start recovery', async () => {
	for (const problem of ['ticket', 'workspace', 'model', 'solo']) {
		const { chat, info, resumed, events, calls } = interruptedChat();
		if (problem === 'ticket') chat.teams.recoverable = [{ ...info, ticket: 'new' }];
		if (problem === 'workspace') Object.defineProperty(chat, 'workspacePath', { value: '/different' });
		if (problem === 'model') info.models.push('disabled');
		if (problem === 'solo') chat.sendMessage('new solo');
		expect(await chat.resumeTeam(info)).toBe(false);
		expect(resumed).toEqual([]);
		expect(events.length).toBeGreaterThan(0);
		expect(calls.some(c => c.name === 'session_load')).toBe(false);
		if (problem === 'solo') expect(chat.isStreaming).toBe(true);
	}
});

test('only-saving a result works with no configured models or stream URL', async () => {
	const { chat, info, resumed } = interruptedChat();
	info.finalizing = true;
	chat._availableModels = [];
	chat._buildStreamUrl = () => {
		throw Error('endpoint unavailable');
	};
	expect(await chat.resumeTeam(info)).toBe(true);
	expect(resumed[0][1].url).toBe('');
});

test('a delayed restore cannot replace a newly selected conversation', async () => {
	const { chat, info } = interruptedChat();
	const accepted = Promise.withResolvers();
	chat.teams.resume = () => accepted.promise;
	const resume = chat.resumeTeam(info);
	await tick();
	await chat.loadSessionAsync('fresh');
	accepted.resolve(true);
	await resume;
	expect(chat.sessionId).toBe('fresh');
});

test('an interrupted chat cannot be deleted or overwritten by a new send or rollback', async () => {
	const { chat, info, calls } = interruptedChat();
	await chat.loadSessionAsync(info.session);
	chat._messages[0].checkpointLabel = 'older';
	chat.revertToMessage(0);
	await chat.deleteSession(info.session);
	expect(calls.some(c => ['session_delete', 'checkpoint_rollback'].includes(c.name))).toBe(false);
	chat.sendMessage('new task');
	expect(chat.sessionId).not.toBe(info.session);
	expect(chat.messages.map(m => m.content)).toEqual(['new task']);
});
