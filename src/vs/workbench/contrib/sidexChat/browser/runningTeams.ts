import type { ISidexChatService } from './sidexChatService.js';
import type { RunningTeam } from './teamHub.js';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, name: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = 'sc-team-' + name;
	return node;
}

function createRow(team: RunningTeam, select: () => void) {
	const row = element('div', 'running-row');
	row.dataset.session = team.session;
	row.dataset.turn = team.turn;
	const info = element('div', 'running-info');
	const name = element('strong', 'running-title');
	const project = element('span', 'running-project');
	const tasks = element('div', 'running-tasks');
	const progress = element('span', 'running-progress');
	const pending = element('span', 'running-pending');
	const action = element('button', 'takeover');
	action.type = 'button';
	action.onclick = select;
	info.append(project, name, progress, pending, tasks);
	row.append(info, action);
	return { row, name, project, tasks, progress, pending, action, keywords: '' };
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
	private opening?: string;

	constructor(parent: HTMLElement, private readonly service: ISidexChatService) {
		const header = element('div', 'running-header');
		this.root.setAttribute('aria-label', '所有窗口的协作任务');
		this.toggle.type = 'button';
		this.toggle.setAttribute('aria-expanded', 'true');
		this.toggle.onclick = () => {
			this.list.hidden = this.search.hidden = !this.list.hidden;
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
		this.root.hidden = !teams.length;
		if (!teams.length) {
			this.search.value = '';
			this.error.hidden = true;
		}
		const active = teams.find(t => t.active);
		const remote = active && active.root !== this.service.workspacePath;
		this.notice.hidden = !remote && (!active || active.isOwner);
		this.notice.textContent = remote ? '任务仍在原项目执行，新对话使用当前项目。' : '其他窗口正在管理此任务，接管后可操作。';
		const pending = teams.reduce((sum, t) => sum + t.pending, 0);
		this.toggle.textContent = '运行中 ' + teams.length + (pending ? ' · ' + pending + ' 待审批' : '');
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
			const title = team.title || '多 Agent 协作';
			const project = team.root.split(/[\\/]/).filter(Boolean).at(-1) || team.root;
			item.name.textContent = title;
			item.name.title = title;
			item.project.textContent = project;
			item.project.title = team.root;
			item.progress.textContent = team.done + '/' + team.total;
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
		this.filter();
	}

	private filter(): void {
		const query = this.search.value.trim().toLowerCase();
		let found = false;
		for (const item of this.rows.values()) {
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
		this.root.remove();
	}
}
