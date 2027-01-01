/*---------------------------------------------------------------------------------------------
 *  One socket per team attempt. The service owns approvals and native I/O,
 *  the model only supplies tool arguments.
 *--------------------------------------------------------------------------------------------*/

import type { TeamJournal } from './teamCheckpoint.js';
import type { TeamRequest, TeamResponse } from './teamRuntime.js';
import type { PermissionMode } from './sidexChatService.js';

export type TeamMode = 'single' | 'auto' | 'team';

export function teamGoal(mode: TeamMode, text: string): string | undefined {
	const command = /^\/orchestrate\s+([\s\S]+)/i.exec(text.trim());
	if (command) { return command[1].trim(); }
	if (mode === 'team') { return text; }
	if (mode === 'single') { return undefined; }
	// Decide from the user's own words, never from an attached file or a quoted review.
	const parallel = /多\s*agent|并行(?:调查|分析|处理|开发|执行)|multi[- ]agent|in parallel/i;
	const change = /修复|优化|实现|重构|开发|修改|\b(?:implement|fix|optimize|refactor)\b/i;
	const verify = /测试|回归|验证|审查|评审|\b(?:tests?|verify|review)\b/i;
	return parallel.test(text) || (change.test(text) && verify.test(text)) ? text : undefined;
}

export interface TeamTool {
	taskId: string;
	name: string;
	path?: string;
	status: 'running' | 'done' | 'error';
	detail?: string;
	before?: string;
}

export interface TeamApproval {
	id: string;
	taskId: string;
	title: string;
	name: string;
	detail: string;
	decide(allow: boolean): void | Promise<boolean>;
}

export interface TransportOptions {
	url: string;
	journal?: TeamJournal;
	cwd: string;
	mode: string;
	permission: PermissionMode;
	create?(url: string): WebSocket;
	enabled(model: string): boolean;
	dirty(path: string): boolean;
	invoke(cmd: string, args: Record<string, unknown>): Promise<unknown>;
	approve(info: Omit<TeamApproval, 'decide'>, signal: AbortSignal): Promise<boolean>;
	changed(tool: TeamTool): void;
}

const readers = new Set(['cwd', 'read_file', 'list_dir', 'tree', 'search_files', 'grep', 'glob', 'git_status', 'git_log', 'git_diff_file']);

function relativePath(raw: string, cwd: string): string {
	const root = cwd.replace(/\\/g, '/').replace(/\/$/, '') + '/';
	let path = raw.replace(/\\/g, '/');
	if (path.startsWith(root)) { path = path.slice(root.length); }
	if (/^(?:\/|[a-z]:)/i.test(path) || path.split('/').some(s => s === '..' || s.toLowerCase() === '.git')) {
		throw new Error('文件超出任务范围');
	}
	return path.split('/').filter(s => s && s !== '.').join('/');
}

export class TeamTransport {
	constructor(private readonly options: TransportOptions) { }

	async run(req: TeamRequest): Promise<TeamResponse> {
		const { task, signal } = req;
		const opts = this.options;
		signal.throwIfAborted();
		if (!opts.enabled(task.model)) { throw new Error('该任务的模型已停用或不可用'); }
		const socket = opts.create?.(opts.url) ?? new WebSocket(opts.url);
		const versions = new Map<string, string>();
		const calls = new Set<string>();
		const lifetime = new AbortController();
		const session = 'team-' + crypto.randomUUID();
		const readOnly = req.readOnly || opts.mode !== 'agent' || opts.permission === 'plan_only' || task.role !== 'worker';
		return new Promise((resolve, reject) => {
			let output = '';
			let failure = '';
			let pending = 0;
			let cost = 0;
			let input = 0;
			let generated = 0;
			const abort = () => finish('已取消');
			const finish = (error?: string) => {
				if (lifetime.signal.aborted) { return; }
				lifetime.abort();
				signal.removeEventListener('abort', abort);
				socket.close();
				if (error || failure || pending) {
					reject(new Error(error || failure || '仍有工具未完成'));
				} else {
					resolve({ output });
				}
			};
			signal.addEventListener('abort', abort, { once: true });
			socket.onclose = () => finish('连接中断，请检查已执行的操作后再重试');
			socket.onerror = () => finish('模型连接失败');
			socket.onopen = () => {
				if (lifetime.signal.aborted) { return; }
				try {
					socket.send(JSON.stringify({
						session_id: session, sidex_team_role: task.role, cwd: opts.cwd,
						mode: readOnly && task.role === 'worker' && opts.mode === 'agent' ? 'ask' : opts.mode, model: task.model, permission_mode: opts.permission,
						message: req.prompt + (opts.journal?.context(task.id) ?? ''), local_exec: true, tool_execution: 'local',
						context: { workspace_folders: [opts.cwd] },
					}));
				} catch { finish('请求发送失败'); }
			};
			socket.onmessage = event => {
				if (lifetime.signal.aborted) { return; }
				try {
					const chunk = JSON.parse(event.data);
					switch (chunk.type) {
						case 'turn_complete':
							output = '';
							break;
						case 'text':
							output += chunk.content || '';
							break;
						case 'cost_update': {
							const nextCost = chunk.pricing_known === true ? chunk.total_cost : undefined;
							const used = chunk.usage;
							const known = used && (used.input_tokens > 0 || used.output_tokens > 0);
							req.reportUsage({
								costUSD: Number.isFinite(nextCost) ? Math.max(0, nextCost - cost) : undefined,
								inputTokens: known ? Math.max(0, used.input_tokens - input) : undefined,
								outputTokens: known ? Math.max(0, used.output_tokens - generated) : undefined,
							});
							if (Number.isFinite(nextCost)) { cost = nextCost; }
							if (known) { input = used.input_tokens; generated = used.output_tokens; }
							break;
						}
						case 'tool_request': {
							const id = chunk.tool_call_id;
							if (typeof id !== 'string' || !id) { finish('工具请求缺少标识'); return; }
							if (calls.has(id)) { return; }
							calls.add(id);
							pending++;
							const tool: TeamTool = { taskId: task.id, name: chunk.name, status: 'running' };
							void this.execute(tool, chunk.arguments, req, readOnly, versions, lifetime.signal).then(
								result => ({ output: result, error: '' }),
								e => {
									const error = String(e instanceof Error ? e.message : e);
									tool.detail = error.slice(0, 400);
									// A rejected write or command cannot be reported as successful.
									if (!readers.has(tool.name)) { failure = tool.detail; }
									return { output: '', error };
								}
							).then(result => {
								pending--;
								if (lifetime.signal.aborted) { return; }
								tool.status = result.error ? 'error' : 'done';
								opts.changed(tool);
								socket.send(JSON.stringify({ type: 'tool_response', tool_call_id: id, ...result }));
							}).catch(() => finish('工具响应发送失败'));
							break;
						}
						case 'error': finish(chunk.error || chunk.content || '请求失败'); break;
						case 'done': finish(); break;
					}
				} catch { finish('模型响应无效'); }
			};
		});
	}

	private async execute(tool: TeamTool, raw: string, req: TeamRequest, readOnly: boolean,
		versions: Map<string, string>, signal: AbortSignal): Promise<string> {
		const { name } = tool;
		const { task } = req;
		const opts = this.options;
		const write = name === 'edit_file' || name === 'write_file';
		const shell = name === 'shell';
		if (task.role === 'planner' || task.role === 'summary' || (!readers.has(name) && (readOnly || !(write || shell)))) {
			throw new Error('此任务无权使用工具 ' + name);
		}
		const args = JSON.parse(raw || '{}');
		const path = relativePath(args.path ?? '', opts.cwd);
		if (path) { args.path = path; tool.path = path; }
		if (write && (!path || !task.paths.includes(path))) { throw new Error('未分配此文件 ' + path); }
		const id = crypto.randomUUID();
		opts.changed(tool);
		const journal = (write || shell) ? opts.journal : undefined;
		if (journal?.restored && await journal.alreadyExecuted(tool, args)) {
			return '此操作在中断前已成功，本次未重复执行。请重新检查当前状态。';
		}
		signal.throwIfAborted();
		if (shell || (write && (journal?.restored || (opts.permission !== 'auto_edits' && opts.permission !== 'auto_all')))) {
			const detail = shell
				? '命令可访问工作区外的资源，可能产生不可撤销的影响。执行目录为 ' + opts.cwd + '\n' + args.command
				: path + '\n' + (write && name === 'edit_file' ? '- ' + args.old_string + '\n+ ' + args.new_string : args.content);
			const warning = journal?.restored?.info.uncertain ? '上次操作的结果未确认，请先检查工作区，避免重复执行。\n' : '';
			const allowed = await opts.approve({ id, taskId: task.id, title: task.title, name, detail: warning + detail }, signal);
			if (!allowed) { throw new Error('操作已拒绝或授权超时'); }
		}
		signal.throwIfAborted();
		if (write && opts.dirty(path)) { throw new Error('文件有未保存的更改，已暂停写入 ' + path); }
		const effect = journal ? await journal.prepare(tool, args) : undefined;
		signal.throwIfAborted();
		const cancel = () => { void opts.invoke('agent_cancel_team_tool', { id }).catch(() => {}); };
		signal.addEventListener('abort', cancel, { once: true });
		try {
			const result = await opts.invoke('agent_team_tool', {
				id, request: {
					name, arguments: args, cwd: opts.cwd, readOnly,
					paths: task.paths, expected: versions.get(path),
				},
			}) as { output: string; version?: string; before?: string };
			signal.throwIfAborted();
			if (journal && effect) { await journal.complete(effect); }
			if (write) { tool.before = result.before; }
			if (result.version) { versions.set(path, result.version); }
			return result.output;
		} finally {
			signal.removeEventListener('abort', cancel);
		}
	}
}
