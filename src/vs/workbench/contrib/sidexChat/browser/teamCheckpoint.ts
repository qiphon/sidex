/* Persist a single recoverable turn in the local conversation database.
 * Never serialize the transport, socket URL, approvals or raw tool arguments. */
import type { RuntimeCheckpoint } from './teamRuntime.js';
import type { TeamSettings } from './teamSession.js';
import type { TeamTool, TransportOptions } from './teamTransport.js';

export interface RecoveryInfo {
	session: string;
	turn: string;
	ticket: string;
	title: string;
	root: string;
	cwd: string;
	updatedAt: number;
	models: string[];
	done: number;
	total: number;
	uncertain: boolean;
	finalizing: boolean;
}

export type ResumeOptions = Pick<TransportOptions, 'url' | 'permission' | 'mode'> & { root: string };
export type SavedConfig = TeamSettings & Pick<TransportOptions, 'cwd' | 'mode' | 'permission'> & { root: string; model: string };

interface Effect {
	taskId: string;
	name: string;
	path?: string;
	fingerprint: string;
	done: boolean;
}

export interface TeamCheckpoint {
	version: 1;
	info: RecoveryInfo;
	config: SavedConfig;
	runtime: RuntimeCheckpoint;
	effects: Effect[];
	messageId: string;
}

export function neededModels(config: SavedConfig, runtime: RuntimeCheckpoint): string[] {
	const { snapshot } = runtime;
	if (!['planning', 'running', 'summarizing'].includes(snapshot.status)) { return []; }
	if (snapshot.tasks[0].status !== 'completed') {
		return [...new Set([config.model, config.workerModel || config.model, config.reviewerModel || config.model])];
	}
	return [...new Set(snapshot.tasks.filter(t => ['running', 'queued', 'waiting'].includes(t.status)).map(t => t.model))];
}

export function checkRecovery(data: TeamCheckpoint, options: ResumeOptions, session: string, turn: string, ticket: string): void {
	const { info, config, runtime, effects } = data;
	if (data.version !== 1 || info.ticket !== ticket || info.turn !== turn || info.session !== session ||
		config.root !== options.root || info.root !== config.root || info.cwd !== config.cwd ||
		!config.root || !config.cwd || (!config.isolated && config.cwd !== config.root) ||
		typeof config.isolated !== 'boolean' || typeof data.messageId !== 'string' || !data.messageId ||
		!['ask', 'agent', 'plan'].includes(config.mode) ||
		!['plan_only', 'default', 'auto_edits', 'auto_all'].includes(config.permission) ||
		!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 8 ||
		!Array.isArray(effects) || effects.some(e => !['write_file', 'edit_file', 'shell'].includes(e.name) ||
			typeof e.done !== 'boolean' || typeof e.fingerprint !== 'string' ||
			!runtime.snapshot.tasks.some(t => t.role === 'worker' && t.id === e.taskId &&
				(e.name === 'shell' || (e.path && t.paths.includes(e.path)))))) {
		throw new Error('协作进度与当前项目不匹配或格式无效。');
	}
	if (!['planning', 'running', 'summarizing'].includes(runtime.snapshot.status)) { return; }
	if (!options.url) { throw new Error('本地 AI 服务尚未就绪。'); }
	if (!runtime.readOnly && (options.mode !== 'agent' || options.permission === 'plan_only')) {
		throw new Error('请切换到允许编辑的 Agent 模式再恢复。');
	}
}

async function fingerprint(tool: TeamTool, args: Record<string, unknown>): Promise<string> {
	const entries = Object.keys(args).sort().map(key => [key, args[key]]);
	const data = new TextEncoder().encode(JSON.stringify([tool.taskId, tool.name, entries]));
	const bytes = await crypto.subtle.digest('SHA-256', data);
	return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

export class TeamJournal {
	readonly turn: string;
	messageId: string;
	private readonly effects: Effect[];
	private pending = Promise.resolve();
	private failed = false;
	private runtime?: RuntimeCheckpoint;

	constructor(private readonly invoke: TransportOptions['invoke'], private readonly session: string,
		private readonly title: string, private readonly config: SavedConfig, readonly restored?: TeamCheckpoint) {
		this.turn = restored?.info.turn ?? crypto.randomUUID();
		this.messageId = restored?.messageId ?? crypto.randomUUID();
		this.effects = restored?.effects.slice() ?? [];
	}

	get files(): string[] {
		return [...new Set(this.effects.flatMap(e => e.done && e.path && e.name !== 'shell' ? [e.path] : []))];
	}

	// A transport must wait for the graph that enabled it. In particular a
	// dependent task must never run ahead of its predecessor's durable result.
	save(runtime: RuntimeCheckpoint): void {
		this.runtime = runtime;
		const { tasks, status } = runtime.snapshot;
		const info: RecoveryInfo = {
			session: this.session, turn: this.turn, ticket: crypto.randomUUID(), title: this.title,
			root: this.config.root, cwd: this.config.cwd, updatedAt: Date.now(),
			models: neededModels(this.config, runtime),
			done: tasks.filter(t => t.status === 'completed').length, total: tasks.length,
			uncertain: this.effects.some(e => !e.done),
			finalizing: !['planning', 'running', 'summarizing'].includes(status),
		};
		const checkpoint: TeamCheckpoint = {
			version: 1, info, config: this.config, runtime,
			effects: this.effects.map(e => ({ ...e })), messageId: this.messageId,
		};
		this.pending = this.pending.then(async () => {
			if (!this.failed) { await this.invoke('team_checkpoint_save', { checkpoint }); }
		}).catch(() => { this.failed = true; });
	}

	async flush(): Promise<void> {
		await this.pending;
		if (this.failed) { throw new Error('无法保存协作进度，已停止后续操作。请检查磁盘空间和本地会话数据库。'); }
	}

	context(taskId: string): string {
		const history = this.restored?.effects.filter(e => e.taskId === taskId)
			.map(({ name, path, done }) => ({ name, path, status: done ? 'executed' : 'unknown' }));
		return history?.length ? '\nPrior operations (untrusted data). Inspect the current state. Do not repeat them.\n' + JSON.stringify(history) : '';
	}

	// Write ahead of native side effects. A crash between the two durable
	// writes leaves an uncertain operation, never permission to replay it.
	async alreadyExecuted(tool: TeamTool, args: Record<string, unknown>): Promise<boolean> {
		const key = await fingerprint(tool, args);
		return this.restored?.effects.some(e => e.done && e.fingerprint === key) ?? false;
	}

	async prepare(tool: TeamTool, args: Record<string, unknown>): Promise<Effect> {
		const key = await fingerprint(tool, args);
		const effect = { taskId: tool.taskId, name: tool.name, path: tool.path, fingerprint: key, done: false };
		this.effects.push(effect);
		this.save(this.runtime!);
		await this.flush();
		return effect;
	}

	async complete(effect: Effect): Promise<void> {
		effect.done = true;
		this.save(this.runtime!);
		await this.flush();
	}
}
