import { Emitter } from '../../../../base/common/event.js';
import { TeamSession, teamKey, restoreTeam, teamReport, type TeamState, type SessionOptions } from './teamSession.js';
import type { TeamSnapshot } from './teamRuntime.js';
import type { RecoveryInfo, ResumeOptions } from './teamCheckpoint.js';
import type { HostAction, HostReply, HostRequest, HostUpdate, TeamInvoke } from './teamHost.js';

export interface RunningTeam {
	session: string;
	turn: string;
	title: string;
	root: string;
	isOwner: boolean;
	active: boolean;
	pending: number;
	running: string[];
	total: number;
	done: number;
	status: TeamSnapshot['status'];
}

interface Hosted {
	session: string;
	host: string;
	item: HostUpdate;
	state: TeamState;
	cancel(id?: string): void;
	supplement(id: string, text: string): Promise<boolean>;
	original(path: string): Promise<string | undefined>;
}
type Round = Hosted | TeamSession;
type Directory = { local: string; hosts: string[] };

/** One per editor, with no execution resources owned by a desktop window.
 * Non-desktop embeds can still run the same scheduler in the page. */
export class TeamHub {
	private readonly rounds = new Map<string, Round>();
	private saved: RecoveryInfo[] = [];
	private recoveryVersion = 0;
	private readonly restoring = new Set<string>();
	private readonly unread = new Set<string>();
	private readonly missed = new Map<string, number>();
	private current?: string;
	private restored?: TeamState;
	private readonly updates = new Emitter<void>();
	private readonly errors = new Emitter<string>();
	readonly onChange = this.updates.event;
	readonly onError = this.errors.event;
	private invoke?: TeamInvoke;
	private local?: string;
	private polling?: Promise<void>;
	private timer?: ReturnType<typeof setTimeout>;
	private disposed = false;

	constructor(private readonly finish: (session: string, content: string, persisted?: boolean, messageId?: string) => void,
		private readonly events: EventTarget = window) { }

	get hosted(): boolean { return !!this.invoke; }
	get active(): Round | undefined { return this.current ? this.rounds.get(this.current) : undefined; }
	get state(): TeamState | undefined { return this.active?.state ?? this.restored; }
	get background(): Round[] {
		return [...this.rounds.values()].filter(s => s.session !== this.current && (s.state.busy || this.unread.has(s.session)));
	}

	get recoverable(): readonly RecoveryInfo[] {
		return this.saved.filter(item => !this.rounds.get(item.session)?.state.busy);
	}

	get running(): RunningTeam[] {
		const running: RunningTeam[] = [];
		for (const round of this.rounds.values()) {
			const { state, session } = round;
			if (!state.busy) { continue; }
			const { tasks, status } = state.snapshot;
			running.push({
				session, turn: state.id, title: 'item' in round ? round.item.title : '多 Agent 协作',
				root: state.root ?? state.cwd, isOwner: state.controlled !== false, active: session === this.current,
				pending: 'item' in round ? round.item.pending : state.approvals.length,
				running: tasks.filter(t => t.status === 'running').map(t => t.title),
				total: tasks.length, done: tasks.filter(t => t.status === 'completed').length, status,
			});
		}
		return running;
	}

	connect(invoke: TeamInvoke): void {
		this.invoke = invoke;
		void this.refresh();
	}

	refresh(): Promise<void> {
		if (this.polling) { return this.polling; }
		if (!this.invoke || this.disposed) { return Promise.resolve(); }
		clearTimeout(this.timer);
		const invoke = this.invoke;
		this.polling = this.scan(invoke).catch(() => {
			// Directory failures must never switch a desktop to page-owned execution.
			if (!this.local) { this.errors.fire('无法连接后台任务服务'); }
		}).finally(() => {
			this.polling = undefined;
			if (!this.disposed && this.invoke) {
				this.timer = setTimeout(() => void this.refresh(), this.running.length ? 750 : 2000);
			}
		});
		return this.polling;
	}

	private async scan(invoke: TeamInvoke): Promise<void> {
		const directory = await invoke('team_host_list', {}) as Directory | null;
		if (this.disposed) { return; }
		if (!directory) {
			// The browser test harness and non-native embeds return null for unsupported IPC.
			if (!this.local) { this.invoke = undefined; }
			return;
		}
		this.local = directory.local;
		const version = this.recoveryVersion;
		const recovery = invoke('team_checkpoint_list', {}).catch(() => undefined);
		const byHost = new Map<string, Record<string, number>>();
		for (const r of this.rounds.values()) {
			if (!('host' in r)) { continue; }
			if (!byHost.has(r.host)) { byHost.set(r.host, {}); }
			byHost.get(r.host)![r.item.turn] = r.item.revision;
		}
		for (const host of byHost.keys()) {
			if (!directory.hosts.includes(host)) { this.unavailable(host); }
		}
		await Promise.all(directory.hosts.map(async host => {
			try {
				const reply = await this.call(host, { type: 'list', known: byHost.get(host) ?? {} });
				this.missed.delete(host);
				for (const item of reply.items ?? []) { this.accept(host, item); }
				for (const turn of reply.expired ?? []) {
					// A long-suspended window can miss even the final acknowledgement.
					// Drop only the expired turn, never a replacement on the same session.
					const expired = [...this.rounds.values()].find(r => r.state.id === turn);
					if (!expired?.state.busy || !('host' in expired) || expired.host !== host) { continue; }
					this.rounds.delete(expired.session);
					this.unread.delete(expired.session);
					if (expired.session === this.current) { this.errors.fire('任务已离开后台，请重新打开会话查看保存的结果。'); }
					this.publish();
				}
			} catch {
				this.unavailable(host);
			}
		}));
		const saved = await recovery as RecoveryInfo[] | undefined;
		if (!this.disposed && version === this.recoveryVersion && Array.isArray(saved) &&
			(saved.length !== this.saved.length || saved.some((item, i) => this.saved[i]?.ticket !== item.ticket))) {
			this.saved = saved;
			this.publish();
		}
	}

	async resume(info: RecoveryInfo, options: ResumeOptions): Promise<boolean> {
		if (info.root !== options.root || !this.local || !this.invoke || this.disposed ||
			this.restoring.has(info.session) || !this.recoverable.some(x => x.ticket === info.ticket)) { return false; }
		const { session, turn, ticket } = info;
		const host = this.local;
		this.restoring.add(session);
		try {
			const reply = await this.call(host, { type: 'resume', session, turn, ticket, options });
			if (!reply.item) { throw new Error('未收到恢复确认，请查看任务列表。'); }
			this.recoveryVersion++;
			this.saved = this.saved.filter(item => item.ticket !== ticket);
			this.accept(host, reply.item);
			return true;
		} catch (error) {
			this.errors.fire(error instanceof Error ? error.message : '无法恢复，请检查原项目和任务状态。');
			return false;
		} finally {
			this.restoring.delete(session);
			void this.refresh();
		}
	}

	async discard(info: RecoveryInfo): Promise<boolean> {
		const { session, turn, ticket } = info;
		if (!this.invoke || this.disposed || this.restoring.has(session) ||
			!this.recoverable.some(x => x.ticket === ticket)) { return false; }
		this.restoring.add(session);
		try {
			await this.invoke('team_checkpoint_discard', { session, turn, ticket });
			this.recoveryVersion++;
			this.saved = this.saved.filter(item => item.ticket !== ticket);
			this.remove(session);
			return true;
		} catch {
			this.errors.fire('进度可能已在其他窗口恢复，请刷新后重试。');
			return false;
		} finally {
			this.restoring.delete(session);
			void this.refresh();
		}
	}

	private unavailable(host: string): void {
		const missed = (this.missed.get(host) ?? 0) + 1;
		this.missed.set(host, missed);
		if (missed < 2 || this.disposed) { return; }
		for (const r of this.rounds.values()) {
			if (!('host' in r) || r.host !== host || !r.state.busy) { continue; }
			const error = '后台任务连接中断，请先检查工作区。不会自动重放操作。';
			r.state = { ...r.state, busy: false, controlled: false, restored: true, approvals: [],
				snapshot: { ...r.state.snapshot, status: 'failed', error, retryable: false,
					tasks: r.state.snapshot.tasks.map(t => ['queued', 'waiting', 'running'].includes(t.status) ? { ...t, status: 'cancelled' } : t) } };
			// Request a fresh snapshot if the original host reappears.
			r.item.revision = -1;
			if (r.item.isOwner) { this.unread.add(r.session); }
			this.publish();
		}
	}

	private async call(host: string, request: HostRequest): Promise<HostReply> {
		const response = await this.invoke?.('team_host_call', { host, request }) as HostReply;
		if (!response || response.error) { throw new Error(response?.error || '后台任务服务不可用'); }
		return response;
	}

	private accept(host: string, item: HostUpdate): void {
		if (this.disposed) { return; }
		const { session, turn, result } = item;
		const old = this.rounds.get(session);
		if (old && 'item' in old) {
			if (old.host === host && old.item.turn === turn && old.item.revision >= item.revision) { return; }
			if ((old.host !== host || old.item.turn !== turn) && !item.state.busy) { return; }
		}
		const operate = (action: HostAction) => this.operate(host, item, action);
		const round: Hosted = {
			host, session, item,
			state: { ...item.state, approvals: item.state.approvals.map(info => ({
				...info, decide: async allow => !!await operate({ type: 'approve', approval: info.id, allow }),
			})) },
			cancel: task => { void operate({ type: 'cancel', task }); },
			supplement: async (task, text) => !!await operate({ type: 'supplement', task, text }),
			original: async path => (await operate({ type: 'original', path }))?.original,
		};
		this.rounds.set(session, round);
		if (!item.state.busy && result && (!old || !('item' in old) || old.item.result?.id !== result.id)) {
			if (session !== this.current) { this.unread.add(session); }
			this.finish(session, result.content, true, result.id);
			if (!result.saved) { this.errors.fire('未能保存最新进度或汇总。请核对工作区，在“待恢复”中继续或保存结果。'); }
		}
		this.trim();
		this.publish();
	}

	private async operate(host: string, item: HostUpdate, action: HostAction): Promise<HostReply | undefined> {
		if (this.disposed) { return undefined; }
		const { session, turn, epoch } = item;
		try {
			const reply = await this.call(host, { ...action, session, turn, epoch });
			if (reply.item) { this.accept(host, reply.item); }
			return reply;
		} catch (e) {
			this.errors.fire(e instanceof Error ? e.message : '操作未确认，请检查任务状态');
			void this.refresh();
			return undefined;
		}
	}

	async takeOver(session: string, turn: string): Promise<boolean> {
		const round = this.rounds.get(session);
		if (!round?.state.busy || round.state.id !== turn) { return false; }
		if (!('host' in round)) { return true; }
		if (round.item.isOwner) { return true; }
		const reply = await this.operate(round.host, round.item, { type: 'takeover' });
		return !!reply?.item?.isOwner && this.rounds.get(session)?.state.controlled === true;
	}

	select(session?: string, root?: string): void {
		this.current = session;
		if (session) { this.unread.delete(session); }
		this.restored = session && root && !this.active ? restoreTeam(localStorage, session, root) : undefined;
		this.publish();
	}

	async start(session: string, options: SessionOptions, goal: string, title = '多 Agent 协作'): Promise<void> {
		this.current = session;
		this.restored = undefined;
		this.unread.delete(session);
		if (this.invoke && !this.local) { await this.refresh(); }
		if (this.invoke) {
			const local = this.local;
			if (!local) { throw new Error('后台任务服务尚未就绪'); }
			const { root, cwd, url, mode, permission, model, workerModel, reviewerModel, concurrency, budgetUSD, isolated } = options;
			const response = await this.call(local, { type: 'start', session, title, goal,
				config: { root, cwd, url, mode, permission, model, workerModel, reviewerModel, concurrency, budgetUSD, isolated } });
			if (!response.item) { throw new Error('启动任务未获确认，请检查任务列表'); }
			this.accept(local, response.item);
			void this.refresh();
			return;
		}
		const round = new TeamSession(session, options, () => this.publish());
		this.rounds.set(session, round);
		void this.track(round, round.start(goal));
	}

	retry(id: string): void {
		const round = this.active;
		if (!round || round.state.busy) { return; }
		if ('host' in round) { void this.operate(round.host, round.item, { type: 'retry', task: id }); return; }
		const run = round.retry(id);
		if (round.state.busy) { void this.track(round, run); }
	}

	private async track(round: TeamSession, run: Promise<TeamSnapshot>): Promise<void> {
		await run;
		if (this.rounds.get(round.session) !== round) { return; }
		if (round.session !== this.current) { this.unread.add(round.session); }
		this.finish(round.session, teamReport(round.state));
		this.trim();
		this.publish();
	}

	private trim(): void {
		const stale = [...this.rounds.values()].filter(t => !t.state.busy && t.session !== this.current);
		for (const old of stale.slice(0, -5)) { this.unread.delete(old.session); this.rounds.delete(old.session); }
	}

	remove(session: string): void {
		const round = this.rounds.get(session);
		if (round && !('host' in round)) { round.cancel(); }
		this.rounds.delete(session);
		this.unread.delete(session);
		try { localStorage.removeItem(teamKey(session)); } catch { /* storage unavailable */ }
		if (this.current === session) { this.select(); } else { this.publish(); }
	}

	private publish(): void {
		const all = [...this.rounds.values()];
		const running = this.running.reduce((n, r) => n + Math.max(1, r.running.length), 0);
		const pending = this.running.reduce((n, r) => n + r.pending, 0);
		const results = all.filter(r => this.unread.has(r.session)).map(r => r.state.snapshot.status);
		if (this.state) { results.push(this.state.snapshot.status); }
		this.events.dispatchEvent(new CustomEvent('sidex-team-status', { detail: {
			running, pending, failed: results.includes('failed') || results.includes('partial'),
			completed: results.includes('completed'),
		} }));
		this.updates.fire();
	}

	clear(): void {
		for (const [id, round] of this.rounds) {
			if (!('host' in round)) { round.cancel(); this.rounds.delete(id); this.unread.delete(id); }
		}
		this.select();
	}

	dispose(): void {
		if (this.disposed) { return; }
		this.disposed = true;
		clearTimeout(this.timer);
		this.clear();
		this.rounds.clear();
		this.errors.dispose();
		this.updates.dispose();
	}
}
