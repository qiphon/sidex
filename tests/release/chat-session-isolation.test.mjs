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
				},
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
		_availableModels: [{ id: 'test' }],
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
		[first, 'reply-A'],
	]);
	b.resolve();
	await tick();
	expect(
		saves()
			.slice(2)
			.map(m => [m.sessionId, m.content])
	).toEqual([
		[second, 'B'],
		[second, 'reply-B'],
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
