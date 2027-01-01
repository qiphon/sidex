import { TeamRuntime, type RuntimeCheckpoint, type TeamSnapshot } from './teamRuntime.js';
import { TeamTransport, type TeamApproval, type TeamTool, type TransportOptions } from './teamTransport.js';

export interface TeamSettings {
	workerModel?: string;
	reviewerModel?: string;
	concurrency: number;
	budgetUSD: number;
	isolated: boolean;
}

export interface TeamState {
	id: string;
	snapshot: TeamSnapshot;
	cwd: string;
	isolated: boolean;
	busy: boolean;
	restored?: boolean;
	controlled?: boolean;
	root?: string;
	approvals: TeamApproval[];
	tools: TeamTool[];
	files: string[];
}

export interface SessionOptions extends Omit<TransportOptions, 'approve' | 'changed'>, TeamSettings {
	model: string;
	root: string;
	storage: Storage;
	canRun?(model: string): Promise<boolean>;
}

export function teamKey(session: string): string {
	return 'sidex.team.last.' + session;
}

// Only persist status metadata. The chat database already stores the user's
// message and the final answer. Approvals and tool arguments are never replayed.
export function restoreTeam(storage: Storage, session: string, root: string): TeamState | undefined {
	try {
		const saved = JSON.parse(storage.getItem(teamKey(session)) || 'null');
		if (!saved || saved.root !== root || !Array.isArray(saved.snapshot?.tasks)) { return undefined; }
		const snapshot: TeamSnapshot = saved.snapshot;
		if (saved.busy) {
			snapshot.status = 'failed';
			snapshot.error = '上次任务已中断，请先检查工作区。未自动重放命令。';
			for (const task of snapshot.tasks) {
				if (['queued', 'waiting', 'running'].includes(task.status)) {
					task.status = 'cancelled';
				}
			}
		}
		return { ...saved, snapshot, restored: true, busy: false, approvals: [], tools: [] };
	} catch { return undefined; }
}

export class TeamSession {
	private readonly runtime: TeamRuntime;
	// Only the first pre-edit version in a round is the comparison base.
	private readonly originals = new Map<string, string>();
	private remainingCharacters = 2 * 1024 * 1024;

	original(path: string): string | undefined { return this.originals.get(path); }
	readonly state: TeamState;

	constructor(readonly session: string, private readonly options: SessionOptions, private readonly update: () => void) {
		const transport = new TeamTransport({
			...options,
			approve: (args, signal) => this.approve(args, signal),
			changed: tool => {
				const { files, tools } = this.state;
				if (!tools.includes(tool)) { tools.push(tool); }
				if (tools.length > 120) { tools.shift(); }
				if (tool.status === 'done' && tool.path && ['edit_file', 'write_file'].includes(tool.name) && !files.includes(tool.path)) {
					files.push(tool.path);
					if (tool.before !== undefined && tool.before.length <= this.remainingCharacters) {
						this.originals.set(tool.path, tool.before);
						this.remainingCharacters -= tool.before.length;
					}
				}
				delete tool.before;
				this.update();
			}
		});
		this.runtime = new TeamRuntime({
			model: options.model,
			workerModel: options.workerModel,
			reviewerModel: options.reviewerModel,
			concurrency: options.concurrency,
			budgetUSD: options.budgetUSD,
			readOnly: options.mode !== 'agent' || options.permission === 'plan_only',
			run: async req => {
				if (options.journal) { await options.journal.flush(); }
				if (options.canRun && !await options.canRun(req.task.model)) {
					throw new Error('此模型已停用或不可用');
				}
				return transport.run(req);
			},
			onChange: snapshot => {
				this.state.snapshot = snapshot;
				this.state.busy = ['planning', 'running', 'summarizing'].includes(snapshot.status);
				options.journal?.save(this.runtime.checkpoint());
				this.persist();
				this.update();
			},
		});
		this.state = {
			id: options.journal?.turn ?? crypto.randomUUID(), root: options.root, cwd: options.cwd, isolated: options.isolated, snapshot: this.runtime.snapshot,
			busy: false, approvals: [], tools: [], files: options.journal?.files ?? [],
		};
	}

	private approve(args: Omit<TeamApproval, 'decide'>, signal: AbortSignal): Promise<boolean> {
		return new Promise(resolve => {
			const approvals = this.state.approvals;
			const reject = () => approval.decide(false);
			const timer = setTimeout(reject, args.name === 'shell' ? 120000 : 50000);
			const approval: TeamApproval = {
				...args,
				decide: allow => {
					const index = approvals.indexOf(approval);
					if (index === -1) { return; }
					approvals.splice(index, 1);
					signal.removeEventListener('abort', reject);
					clearTimeout(timer);
					resolve(allow && !signal.aborted);
					this.update();
				},
			};
			signal.addEventListener('abort', reject, { once: true });
			approvals.push(approval);
			this.update();
		});
	}

	private persist(): void {
		const { id, cwd, busy, isolated, files, snapshot } = this.state;
		const tasks = snapshot.tasks.map(task => ({
			...task, goal: '', output: '', error: undefined, supplements: [],
		}));
		try {
			this.options.storage.setItem(teamKey(this.session), JSON.stringify({
				id, cwd, busy, isolated, files, root: this.options.root ?? cwd,
				snapshot: { ...snapshot, tasks, summary: '', error: undefined },
			}));
		} catch { /* The live round stays usable if storage is unavailable. */ }
	}

	resume(data: RuntimeCheckpoint): Promise<TeamSnapshot> { return this.runtime.resume(data); }
	start(goal: string): Promise<TeamSnapshot> { return this.runtime.start(goal); }
	cancel(id?: string): void { this.runtime.cancel(id); }
	retry(id: string): Promise<TeamSnapshot> { return this.runtime.retry(id); }
	supplement(id: string, text: string): boolean { return this.runtime.supplement(id, text); }
}

export function teamReport(state: TeamState): string {
	const { snapshot } = state;
	const { cwd, isolated, files } = state;
	const status = {
		idle: '', planning: '', running: '', summarizing: '', completed: '协作完成',
		cancelled: '已停止，已执行的操作不会自动撤销', partial: '部分完成', failed: '协作未完成',
	}[snapshot.status];
	return [
		'**' + status + '**', snapshot.error, snapshot.summary,
		files.length ? '已修改　' + files.map(f => '\u0060' + f + '\u0060').join('、') : '',
		isolated ? '独立工作树　\u0060' + cwd + '\u0060（保留在本地，未合并）' : '',
	].filter(Boolean).join('\n\n');
}
