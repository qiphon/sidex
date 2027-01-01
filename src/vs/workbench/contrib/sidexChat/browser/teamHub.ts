import { Emitter } from '../../../../base/common/event.js';
import { TeamSession, teamKey, restoreTeam, type TeamState } from './teamSession.js';
import type { TeamSnapshot } from './teamRuntime.js';

/** Separate execution lifetime from view and selection lifetime. */
export class TeamHub {
	private readonly rounds = new Map<string, TeamSession>();
	private readonly unread = new Set<string>();
	private current?: string;
	private restored?: TeamState;
	private readonly updates = new Emitter<void>();
	readonly onChange = this.updates.event;

	constructor(private readonly finish: (session: string, content: string) => void, private readonly events: EventTarget = window) { }

	get active(): TeamSession | undefined { return this.current ? this.rounds.get(this.current) : undefined; }
	get state(): TeamState | undefined { return this.active?.state ?? this.restored; }
	get background(): TeamSession[] {
		return [...this.rounds.values()].filter(s => s.session !== this.current && (s.state.busy || this.unread.has(s.session)));
	}

	select(session?: string, root?: string): void {
		this.current = session;
		if (session) { this.unread.delete(session); }
		this.restored = session && root && !this.active ? restoreTeam(localStorage, session, root) : undefined;
		this.publish();
	}

	start(session: string, options: ConstructorParameters<typeof TeamSession>[1], goal: string): void {
		this.current = session;
		this.restored = undefined;
		const round = new TeamSession(session, options, () => this.publish());
		this.rounds.set(session, round);
		void this.track(round, round.start(goal));
	}

	retry(id: string): void {
		const round = this.active;
		if (!round || round.state.busy) { return; }
		const run = round.retry(id);
		if (round.state.busy) { void this.track(round, run); }
	}

	private async track(round: TeamSession, run: Promise<TeamSnapshot>): Promise<void> {
		const snapshot = await run;
		if (this.rounds.get(round.session) !== round) { return; }
		const { cwd, isolated, files } = round.state;
		const status = {
			idle: '', planning: '', running: '', summarizing: '', completed: '协作完成',
			cancelled: '已停止，已执行的操作不会自动撤销', partial: '部分完成', failed: '协作未完成',
		}[snapshot.status];
		const content = [
			'**' + status + '**', snapshot.error, snapshot.summary,
			files.length ? '已修改　' + files.map(f => '\u0060' + f + '\u0060').join('、') : '',
			isolated ? '独立工作树　\u0060' + cwd + '\u0060（保留在本地，未合并）' : '',
		].filter(Boolean).join('\n\n');
		if (round.session !== this.current) { this.unread.add(round.session); }
		this.finish(round.session, content);
		// Keep retryable sessions in memory, bounding inactive turn data.
		const stale = [...this.rounds.values()].filter(t => !t.state.busy && t.session !== this.current);
		for (const old of stale.slice(0, -5)) { this.unread.delete(old.session); this.rounds.delete(old.session); }
		this.publish();
	}

	remove(session: string): void {
		this.rounds.get(session)?.cancel();
		this.rounds.delete(session);
		this.unread.delete(session);
		try { localStorage.removeItem(teamKey(session)); } catch { /* storage unavailable */ }
		if (this.current === session) { this.select(); } else { this.publish(); }
	}

	private publish(): void {
		const all = [...this.rounds.values()];
		const running = all.reduce((n, r) => n + r.state.snapshot.tasks.filter(t => t.status === 'running').length, 0);
		const pending = all.reduce((n, r) => n + r.state.approvals.length, 0);
		const results = all.filter(r => this.unread.has(r.session)).map(r => r.state.snapshot.status);
		if (this.state) { results.push(this.state.snapshot.status); }
		this.events.dispatchEvent(new CustomEvent('sidex-team-status', { detail: {
			running, pending, failed: results.includes('failed') || results.includes('partial'),
			completed: results.includes('completed'),
		} }));
		this.updates.fire();
	}

	clear(): void {
		for (const round of this.rounds.values()) { round.cancel(); }
		this.unread.clear();
		this.rounds.clear();
		this.select();
	}

	dispose(): void { this.clear(); this.updates.dispose(); }
}
