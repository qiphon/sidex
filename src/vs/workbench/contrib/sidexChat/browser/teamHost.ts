/* A single, application-owned executor per originating process. Editor windows
 * only see snapshots. Transferring control never migrates a socket or a tool. */
import { TeamSession, teamReport, type TeamState, type TeamSettings } from './teamSession.js';
import type { TeamSnapshot } from './teamRuntime.js';
import type { TeamApproval, TransportOptions } from './teamTransport.js';

export type TeamInvoke = TransportOptions['invoke'];
type StartConfig = TeamSettings & Pick<TransportOptions, 'url' | 'cwd' | 'mode' | 'permission'> & { model: string; root: string };
export type HostAction =
	| { type: 'takeover' }
	| { type: 'approve'; approval: string; allow: boolean }
	| { type: 'cancel'; task?: string }
	| { type: 'retry'; task: string }
	| { type: 'supplement'; task: string; text: string }
	| { type: 'original'; path: string };

export type HostRequest =
	| { type: 'list'; known: Record<string, number> }
	| { type: 'start'; session: string; config: StartConfig; title: string; goal: string }
	| (HostAction & { session: string; turn: string; epoch: number });

export interface HostUpdate {
	session: string;
	turn: string;
	epoch: number;
	revision: number;
	title: string;
	root: string;
	isOwner: boolean;
	state: Omit<TeamState, 'approvals'> & { approvals: Omit<TeamApproval, 'decide'>[] };
	pending: number;
	result?: { id: string; content: string; saved: boolean };
}
export interface HostReply {
	error?: string;
	items?: HostUpdate[];
	expired?: string[];
	item?: HostUpdate;
	original?: string;
}

interface Entry {
	round: TeamSession;
	root: string;
	title: string;
	owner: string;
	participants: Set<string>;
	epoch: number;
	revision: number;
	active: boolean;
	result?: HostUpdate['result'];
}

export class TeamHost {
	private readonly rounds = new Map<string, Entry>();
	// Keep terminal acknowledgements separate from the much larger diff cache.
	private readonly completed = new Map<string, { item: HostUpdate; participants: Set<string>; result: Entry['result'] }>();
	private readonly starting = new Set<string>();
	private busyWrite = Promise.resolve();

	constructor(private readonly invoke: TeamInvoke, private readonly storage: Storage,
		private readonly create?: TransportOptions['create']) { }

	// Serialize lifetime updates, including a finish racing another start.
	private updateBusy(): Promise<void> {
		const busy = this.starting.size > 0 || [...this.rounds.values()].some(e => e.active);
		return this.busyWrite = this.busyWrite.catch(() => {}).then(async () => {
			await this.invoke('team_host_busy', { busy });
		});
	}

	private describe(client: string, entry: Entry): HostUpdate {
		const { round, title, root, epoch, revision, result } = entry;
		const isOwner = client === entry.owner;
		const { approvals, snapshot, ...state } = round.state;
		// No prompt, code, raw tool arguments, or approval text in discovery.
		const tasks = snapshot.tasks.map(task => ({
			...task, goal: isOwner && task.role === 'worker' ? task.goal : '',
			paths: isOwner ? task.paths : [], supplements: isOwner ? task.supplements : [],
			output: isOwner && task.role !== 'planner' ? task.output : '', error: isOwner ? task.error : undefined,
		}));
		return {
			session: round.session, turn: state.id, epoch, revision, root, title, isOwner, pending: approvals.length,
			result: entry.participants.has(client) ? result : undefined,
			state: {
				...state, controlled: isOwner, busy: entry.active, tools: isOwner ? state.tools : [], files: isOwner ? state.files : [],
				approvals: isOwner ? approvals.map(({ id, taskId, title, name, detail }) => ({ id, taskId, title, name, detail })) : [],
				snapshot: { ...snapshot, tasks, summary: isOwner ? snapshot.summary : '', error: isOwner ? snapshot.error : undefined },
			},
		};
	}

	async receive(client: string, request: HostRequest): Promise<HostReply> {
		if (request.type === 'list') {
			const items: HostUpdate[] = [];
			const expired = new Set(Object.keys(request.known));
			for (const entry of this.rounds.values()) {
				expired.delete(entry.round.state.id);
				const known = request.known[entry.round.state.id];
				if ((entry.active || known !== undefined) && entry.revision !== known) { items.push(this.describe(client, entry)); }
			}
			for (const turn of expired) {
				const last = this.completed.get(turn);
				if (!last) { continue; }
				expired.delete(turn);
				if (last.item.revision !== request.known[turn]) {
					items.push({ ...last.item, result: last.participants.has(client) ? last.result : undefined });
				}
			}
			return { items, expired: [...expired] };
		}
		const { session } = request;
		const entry = this.rounds.get(session);
		if (this.starting.has(session)) { return { error: '该会话正在启动协作' }; }
		if (request.type === 'start') {
			if (entry?.active) { return { error: '该会话已有运行中的协作' }; }
			const { config, goal, title } = request;
			const models = new Set([config.model, config.reviewerModel, config.workerModel]);
			const round = new TeamSession(session, {
				...config, invoke: this.invoke, storage: this.storage, create: this.create,
				enabled: model => models.has(model),
				canRun: async model => {
					const raw = await this.invoke('settings_get', { section: 'sidex.models.enabled' });
					const ids = typeof raw === 'string' ? JSON.parse(raw) : raw;
					return ids == null || (Array.isArray(ids) && ids.includes(model));
				},
				// The native write guard checks dirty buffers in every live editor.
				dirty: () => false,
			}, () => { next.revision++; });
			const next: Entry = { round, root: config.root, title, owner: client, participants: new Set([client]), epoch: 1, revision: 1, active: true };
			return this.launch(next, () => round.start(goal));
		}
		if (!entry || entry.round.state.id !== request.turn || entry.epoch !== request.epoch) {
			return { error: '控制权或任务已变化，请刷新后重试' };
		}
		if (request.type === 'takeover') {
			if (!entry.active) { return { error: '该任务已结束' }; }
			// No await between comparing the generation and revoking the previous controller.
			entry.owner = client;
			entry.participants.add(client);
			entry.epoch++;
		} else {
			if (entry.owner !== client) { return { error: '请先接管此任务' }; }
			const { round } = entry;
			switch (request.type) {
				case 'original': return { original: round.original(request.path) };
				case 'retry':
					if (entry.active || round.state.snapshot.retryable === false ||
						!round.state.snapshot.tasks.some(t => t.id === request.task && ['cancelled', 'failed'].includes(t.status))) {
						return { error: '当前任务无法重试' };
					}
					return this.launch(entry, () => round.retry(request.task));
				case 'approve': {
					const approval = round.state.approvals.find(a => a.id === request.approval);
					if (!approval) { return { error: '审批已处理或过期' }; }
					approval.decide(request.allow === true);
					break;
				}
				case 'cancel': round.cancel(request.task); break;
				case 'supplement':
					if (!round.supplement(request.task, request.text)) { return { error: '任务已结束，补充未送达' }; }
					break;
				default: return { error: '不支持的协作操作' };
			}
		}
		entry.revision++;
		return { item: this.describe(client, entry) };
	}

	private async launch(entry: Entry, run: () => Promise<TeamSnapshot>): Promise<HostReply> {
		const { session } = entry.round;
		this.starting.add(session);
		let claimed = false;
		try {
			await this.updateBusy();
			claimed = await this.invoke('team_host_claim', { session }) === true;
			if (!claimed) { return { error: '其他窗口正在此会话执行任务' }; }
			this.rounds.set(session, entry);
			entry.result = undefined;
			entry.active = true;
			entry.epoch++;
			void this.finish(entry, run());
			return { item: this.describe(entry.owner, entry) };
		} finally {
			this.starting.delete(session);
			if (!claimed) { await this.updateBusy(); }
		}
	}

	private async finish(entry: Entry, run: Promise<TeamSnapshot>): Promise<void> {
		const { round } = entry;
		try {
			await run;
			const content = teamReport(round.state);
			const id = crypto.randomUUID();
			const record = { id, sessionId: round.session, role: 'assistant', content, toolCalls: null, toolCallId: null, createdAt: Math.floor(Date.now() / 1000) };
			let saved = false;
			for (let attempt = 0; attempt < 3 && !saved; attempt++) {
				try { await this.invoke('session_save_message', record); saved = true; }
				catch { await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1))); }
			}
			entry.result = { id, content, saved };
		} finally {
			await this.invoke('team_host_release', { session: round.session }).catch(() => {});
			entry.active = false;
			entry.revision++;
			// Keep a bounded retry and diff cache only while this process remains alive.
			const stale = [...this.rounds.values()].filter(e => !e.active);
			for (const old of stale.slice(0, -6)) {
				this.rounds.delete(old.round.session);
				const item = this.describe('', old);
				item.state.restored = true;
				item.state.snapshot.retryable = false;
				this.completed.set(item.turn, { item, participants: old.participants, result: old.result });
			}
			for (const turn of [...this.completed.keys()].slice(0, -64)) { this.completed.delete(turn); }
			await this.updateBusy().catch(() => {});
		}
	}
}
