import type { ISidexChatService } from './sidexChatService.js';
import type { RunningTeam } from './teamHub.js';
import type { RecoveryInfo } from './teamCheckpoint.js';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, name: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = 'sc-team-' + name;
	return node;
}

function createRow(team: RunningTeam | RecoveryInfo, select: () => void, interrupted = false) {
	const row = element('div', interrupted ? 'recovery-row' : 'running-row');
	row.dataset.session = team.session;
	row.dataset.turn = team.turn;
	const info = element('div', 'running-info');
	const name = element('strong', 'running-title');
	const project = element('span', 'running-project');
	const tasks = element('div', 'running-tasks');
	const progress = element('span', 'running-progress');
	const pending = element('span', 'running-pending');
	const action = element('button', interrupted ? 'resume' : 'takeover');
	action.type = 'button';
	action.onclick = select;
	info.append(project, name, progress, pending, tasks);
	row.append(info, action);
	return { row, name, project, tasks, progress, pending, action, keywords: '' };
}

function describe(item: ReturnType<typeof createRow>, team: RunningTeam | RecoveryInfo) {
	const title = team.title || '多 Agent 协作';
	const project = team.root.split(/[\\/]/).filter(Boolean).at(-1) || team.root;
	item.name.textContent = title;
	item.name.title = title;
	item.project.textContent = project;
	item.project.title = team.root;
	item.progress.textContent = team.done + '/' + team.total;
	return { project, title };
}

function recoveryKey(team: RecoveryInfo): string {
	return team.turn + '@' + team.ticket;
}

function recoveryRow(team: RecoveryInfo, perform: (discard: boolean) => void) {
	const item = createRow(team, () => perform(false), true);
	const discard = element('button', 'discard');
	const confirm = element('button', 'discard-confirm');
	const cancel = element('button', 'discard-cancel');
	discard.type = confirm.type = cancel.type = 'button';
	discard.textContent = '放弃';
	confirm.textContent = '确认放弃';
	cancel.textContent = '取消';
	const { project, title } = describe(item, team);
	discard.setAttribute('aria-label', '放弃恢复 · ' + project + ' · ' + title);
	item.pending.hidden = true;
	item.keywords = [team.root, team.cwd, title, ...team.models, '待恢复'].join(' ').toLowerCase();
	const time = new Date(team.updatedAt).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
	item.row.append(discard, confirm, cancel);
	confirm.onclick = () => perform(true);
	return { ...item, time, discard, confirm, cancel };
}

/** The directory follows all windows. Selection alone never grants execution rights. */
export class RunningTeams {
	private readonly root = element('section', 'running');
	private readonly toggle = element('button', 'running-toggle');
	private readonly search = element('input', 'running-search');
	private readonly list = element('div', 'running-list');
	private readonly empty = element('div', 'running-empty');
	private readonly notice = element('div', 'remote-notice');
	private readonly error = element('div', 'running-error');
	private readonly rows = new Map<string, ReturnType<typeof createRow>>();
	private readonly recovery = new Map<string, ReturnType<typeof recoveryRow>>();
	private confirming?: string;
	private opening?: string;

	constructor(parent: HTMLElement, private readonly service: ISidexChatService) {
		const header = element('div', 'running-header');
		this.root.setAttribute('aria-label', '所有窗口的协作任务');
		this.toggle.type = 'button';
		this.toggle.setAttribute('aria-expanded', 'true');
		this.toggle.onclick = () => {
			this.list.hidden = this.search.hidden = !this.list.hidden;
			this.confirming = undefined;
			this.update();
			this.toggle.setAttribute('aria-expanded', String(!this.list.hidden));
		};
		this.search.type = 'search';
		this.search.placeholder = '搜索项目、会话或任务';
		this.search.setAttribute('aria-label', this.search.placeholder);
		this.search.oninput = () => this.filter();
		header.append(this.toggle, this.search);
		this.empty.textContent = '没有匹配的协作任务';
		this.list.append(this.empty);
		this.error.hidden = true;
		this.error.setAttribute('role', 'alert');
		this.root.append(header, this.notice, this.error, this.list);
		parent.insertBefore(this.root, parent.querySelector('.sc-messages'));
	}

	update(): void {
		const teams = this.service.teams.running;
		const interrupted = this.service.teams.recoverable ?? [];
		this.root.hidden = !teams.length && !interrupted.length;
		if (this.root.hidden) {
			this.search.value = '';
			this.error.hidden = true;
		}
		const active = teams.find(t => t.active);
		const remote = active && active.root !== this.service.workspacePath;
		this.notice.hidden = !remote && (!active || active.isOwner);
		this.notice.textContent = remote ? '任务仍在原项目执行，新对话使用当前项目。' : '其他窗口正在管理此任务，接管后可操作。';
		const pending = teams.reduce((sum, t) => sum + t.pending, 0);
		this.toggle.textContent = [
			teams.length && '运行中 ' + teams.length,
			pending && pending + ' 待审批',
			interrupted.length && '待恢复 ' + interrupted.length,
		].filter(Boolean).join(' · ');
		const turns = new Set(teams.map(t => t.turn));
		for (const [turn, item] of this.rows) {
			if (!turns.has(turn)) {
				item.row.remove();
				this.rows.delete(turn);
			}
		}
		// Preserve the controls, focus and scroll position when another agent updates.
		const ordered = [...teams].sort((a, b) => Number(b.pending > 0) - Number(a.pending > 0));
		for (const [index, team] of ordered.entries()) {
			const { session, turn } = team;
			let item = this.rows.get(turn);
			if (!item) {
				item = createRow(team, () => this.open(session, turn));
				this.rows.set(turn, item);
			}
			if (this.list.children[index] !== item.row) {
				this.list.insertBefore(item.row, this.list.children[index]);
			}
			const current = team.active && team.isOwner;
			const { project, title } = describe(item, team);
			item.pending.hidden = !team.pending;
			item.pending.textContent = team.pending + ' 待审批';
			item.row.classList.toggle('current', team.active);
			const phase = team.status === 'planning' ? '拆分任务' : team.status === 'summarizing' ? '汇总中' : '等待执行';
			item.tasks.textContent = team.running.join(' · ') || phase;
			item.action.disabled = current || !!this.opening;
			item.action.textContent = this.opening === turn ? '切换中' : current ? '当前' : team.isOwner ? '打开' : '接管';
			item.action.setAttribute('aria-label', item.action.textContent + ' · ' + project + ' · ' + title);
			item.keywords = [team.root, title, ...team.running].join(' ').toLowerCase();
		}
		this.showInterrupted(interrupted, ordered.length);
		this.filter();
	}

	private showInterrupted(interrupted: readonly RecoveryInfo[], offset: number): void {
		// A second interruption can reuse the same turn. Never let a confirmation
		// for its old checkpoint authorize discarding a newer one.
		const keys = new Set(interrupted.map(recoveryKey));
		if (this.confirming && !keys.has(this.confirming)) { this.confirming = undefined; }
		for (const [key, item] of this.recovery) {
			if (!keys.has(key)) {
				item.row.remove();
				this.recovery.delete(key);
			}
		}
		for (const [index, team] of interrupted.entries()) {
			const key = recoveryKey(team);
			let item = this.recovery.get(key);
			if (!item) {
				item = recoveryRow(team, discard => this.recover(team, discard));
				item.discard.onclick = () => { this.confirming = key; this.update(); };
				item.cancel.onclick = () => { this.confirming = undefined; this.update(); };
				this.recovery.set(key, item);
			}
			const before = this.list.children[offset + index];
			if (before !== item.row) { this.list.insertBefore(item.row, before); }
			const local = team.root === this.service.workspacePath;
			const confirm = this.confirming === key;
			item.action.hidden = item.discard.hidden = confirm;
			item.confirm.hidden = item.cancel.hidden = !confirm;
			item.action.disabled = !!this.opening || !local;
			item.discard.disabled = item.confirm.disabled = item.cancel.disabled = !!this.opening;
			item.action.textContent = this.opening === key ? '处理中' : team.finalizing ? '保存结果' : '恢复';
			item.action.setAttribute('aria-label', item.action.textContent + ' · ' + item.project.textContent + ' · ' + item.name.textContent);
			item.tasks.classList.toggle('uncertain', team.uncertain && !confirm);
			item.tasks.title = team.cwd;
			if (confirm) {
				item.tasks.textContent = '将移除恢复记录，保留聊天历史和文件修改。';
			} else if (!local) {
				item.tasks.textContent = '请打开原项目 ' + team.root;
			} else if (team.uncertain) {
				item.tasks.textContent = '操作结果待核对，请先检查工作区。恢复后写入和命令需重新确认。';
			} else {
				item.tasks.textContent = item.time + ' · ' + (team.finalizing ? '仅需保存汇总' : '继续未完成的任务');
			}
		}
	}

	private async recover(team: RecoveryInfo, discard: boolean): Promise<void> {
		const key = recoveryKey(team);
		if (this.opening || !this.recovery.has(key) || (discard && this.confirming !== key)) { return; }
		this.error.hidden = true;
		this.opening = key;
		this.update();
		let success = false;
		try {
			success = discard ? await this.service.teams.discard(team) : await this.service.resumeTeam(team);
		} catch { /* Leave the checkpoint available on a rejected request. */ }
		this.opening = this.confirming = undefined;
		if (!this.root.parentNode) { return; }
		this.update();
		if (!success && this.recovery.has(key)) {
			this.error.textContent = discard ? '未能放弃，请刷新后重试。' : '未能恢复，请检查任务状态及模型配置。';
			this.error.hidden = false;
		}
	}

	private filter(): void {
		const query = this.search.value.trim().toLowerCase();
		let found = false;
		for (const item of [...this.rows.values(), ...this.recovery.values()]) {
			item.row.hidden = !item.keywords.includes(query);
			found ||= !item.row.hidden;
		}
		this.empty.hidden = found;
	}

	async open(session: string, turn: string): Promise<void> {
		const match = this.service.teams.running.find(t => t.turn === turn && t.session === session);
		if (!match || this.opening || (match.active && match.isOwner)) { return; }
		this.error.hidden = true;
		this.opening = turn;
		this.update();
		let success = false;
		try {
			success = await this.service.takeOverTeam(session, turn);
		} catch { /* Display the same recovery guidance as a rejected takeover. */ }
		this.opening = undefined;
		if (!this.root.parentNode) { return; }
		if (!success) {
			this.error.textContent = '无法切换，请检查任务状态后重试。';
			this.error.hidden = false;
		}
		this.update();
	}

	dispose(): void {
		this.rows.clear();
		this.recovery.clear();
		this.root.remove();
	}
}
