import type { TeamSnapshot, TeamStatus, TeamTask, TeamUsage } from './teamRuntime.js';
import type { TeamState } from './teamSession.js';
import './media/teamCards.css';

interface TeamActions {
	cancel(id: string): void;
	retry(id: string): void;
	supplement(id: string, text: string): boolean | Promise<boolean>;
	openFile(path: string): void;
}

const taskStatus: Record<TeamStatus, string> = {
	queued: '排队中', waiting: '等待依赖', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已停止', blocked: '已阻塞'
};
const roundStatus: Record<TeamSnapshot['status'], string> = {
	idle: '准备中', planning: '拆分任务', running: '协作中', summarizing: '汇总中',
	completed: '已完成', partial: '部分完成', failed: '失败', cancelled: '已停止'
};
const roles = { planner: '规划', worker: '执行', reviewer: '审查', summary: '汇总' };

function element<K extends keyof HTMLElementTagNameMap>(tag: K, style = '', label = ''): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (style) {
		node.className = 'sc-team-' + style;
	}
	node.textContent = label;
	return node;
}

function button(style: string, label: string, action: () => void): HTMLButtonElement {
	const node = element('button', style, label);
	node.type = 'button';
	node.onclick = action;
	return node;
}

function usage(u: TeamUsage): string {
	const cost = u.costUSD === undefined ? '费用未知' : '$' + Number(u.costUSD.toFixed(6));
	return '输入 ' + (u.inputTokens ?? '—') + ' · 输出 ' + (u.outputTokens ?? '—') + ' · ' + cost;
}

function createRow(id: string, actions: TeamActions, add: () => void) {
	const row = element('details', 'task');
	row.dataset.id = id;
	const heading = element('summary');
	const role = element('span', 'role');
	const label = element('span', 'name');
	const status = element('span', 'status');
	heading.append(role, label, status);
	const body = element('div', 'body');
	const info = element('div', 'info');
	const text = element('div', 'text');
	const controls = element('div', 'actions');
	const supplement = button('add', '补充要求', add);
	const cancel = button('cancel', '停止此项', () => actions.cancel(id));
	const retry = button('retry', '重试此项', () => actions.retry(id));
	controls.append(supplement, cancel);
	body.append(info, text, controls);
	row.append(heading, body);
	return { row, role, label, status, info, text, controls, cancel, retry, supplement };
}

/** Keep form controls and open rows mounted while sibling agents and tool events arrive. */
export class TeamCards {
	private readonly root = element('section', 'cards');
	private readonly collapse = button('collapse', '', () => this.fold(!this.list.hidden));
	private readonly main = button('main', '补充给主 Agent', () => this.edit('main'));
	private readonly approval = element('div', 'approval');
	private readonly requestTitle = element('strong');
	private readonly toolbar = element('div', 'toolbar');
	private readonly search = element('input', 'search');
	private readonly filter = element('select', 'filter');
	private readonly list = element('div', 'list');
	private readonly files = element('div', 'files');
	private readonly rows = new Map<string, ReturnType<typeof createRow>>();
	private readonly totals = element('div', 'totals');
	private readonly error = element('div', 'error');
	private readonly empty = element('div', 'empty', '无匹配任务');
	private readonly followup = element('form', 'followup');
	private readonly draft = element('textarea');
	private readonly drafts = new Map<string, string>();
	private readonly note = element('div', 'note');
	private readonly submit = button('submit', '发送', () => this.send());
	private sending?: symbol;
	private target?: string;
	private state?: TeamState;
	private turn?: string;
	private approvalId?: string;

	constructor(parent: HTMLElement, private readonly actions: TeamActions) {
		this.root.setAttribute('aria-label', '多 Agent 协作');
		this.root.hidden = true;
		const header = element('div', 'header');
		header.append(this.collapse, this.main);
		this.search.type = 'search';
		this.search.placeholder = '搜索任务、文件或工具';
		this.search.setAttribute('aria-label', this.search.placeholder);
		this.search.oninput = () => this.filterList();
		this.filter.setAttribute('aria-label', '筛选任务状态');
		for (const [value, title] of Object.entries({ all: '全部', active: '执行中', pending: '待处理', failed: '未完成' })) {
			const option = element('option', '', title);
			option.value = value;
			this.filter.append(option);
		}
		this.filter.onchange = () => this.filterList();
		this.toolbar.append(this.search, this.filter);
		this.list.append(this.empty, this.files, this.totals);
		this.followup.hidden = true;
		this.draft.rows = 1;
		this.draft.setAttribute('aria-label', '补充要求');
		this.draft.onkeydown = e => {
			if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey && !e.isComposing)) {
				e.preventDefault();
				e.stopPropagation();
				if (e.key === 'Escape') {
					this.edit();
				} else {
					this.send();
				}
			}
		};
		this.followup.onsubmit = e => { e.preventDefault(); this.send(); };
		const compose = element('div', 'compose');
		compose.append(this.draft, this.submit, button('close', '取消', () => this.edit()));
		this.followup.append(this.note, compose);
		this.root.append(header, this.error, this.toolbar, this.list, this.followup);
		parent.append(this.root);
	}

	update(state: TeamState | undefined): void {
		this.state = state;
		this.root.hidden = !state;
		if (!state || state.id !== this.turn) {
			this.edit();
			this.drafts.clear();
			this.sending = undefined;
			this.submit.disabled = false;
			this.rows.forEach(r => r.row.remove());
			this.rows.clear();
			this.search.value = '';
			this.filter.value = 'all';
			this.approvalId = undefined;
			this.list.scrollTop = 0;
			this.turn = state?.id;
			this.fold(false);
		}
		if (!state) {
			this.renderApproval();
			this.files.replaceChildren();
			this.error.textContent = this.totals.textContent = '';
			return;
		}
		const { snapshot, busy, restored } = state;
		const readonly = restored || state.controlled === false;
		const tasks = snapshot.tasks;
		const done = tasks.filter(t => t.status === 'completed').length;
		this.collapse.textContent = '协作 · ' + roundStatus[snapshot.status] + '　' + done + '/' + tasks.length;
		this.collapse.title = state.cwd;
		this.main.hidden = !busy || readonly;
		this.error.hidden = !snapshot.error;
		this.error.textContent = snapshot.error || '';
		this.totals.textContent = (state.isolated ? '隔离工作区 · ' : '') + usage(snapshot.usage) + '\n' + state.cwd;
		this.files.replaceChildren(...(state.controlled === false ? [] : state.files.map(path => button('file', path, () => this.actions.openFile(path)))));
		this.renderApproval(readonly ? undefined : state.approvals[0]);

		for (const task of tasks) {
			this.updateRow(task, state);
		}
		this.filterList();
		if (this.target && (!busy || readonly || (this.target !== 'main' && this.rows.get(this.target)?.supplement.hidden))) {
			this.edit();
		}
	}

	private fold(collapse: boolean): void {
		this.collapse.setAttribute('aria-expanded', String(!collapse));
		this.list.hidden = this.toolbar.hidden = collapse;
		this.followup.hidden = collapse || !this.target;
	}

	private renderApproval(request?: TeamState['approvals'][number]): void {
		if (!request) {
			this.approval.remove();
			this.approval.replaceChildren();
			this.approvalId = undefined;
			return;
		}
		this.requestTitle.textContent = this.state!.approvals.length + ' 项待确认 · ' + request.title + ' · ' + request.name;
		if (this.approvalId === request.id) {
			return;
		}
		this.approvalId = request.id;
		const detail = element('div', 'detail', this.state!.cwd + '\n' + request.detail);
		const controls = element('div', 'actions');
		const decide = async (allow: boolean) => {
			const active = this.state?.approvals[0];
			if (!active || active.id !== request.id || this.state?.restored || this.state?.controlled === false || approve.disabled || !this.approval.contains(approve)) {
				return;
			}
			approve.disabled = deny.disabled = true;
			try {
				if (await active.decide(allow) !== false) { return; }
			} catch { /* Let the user retry an unconfirmed decision. */ }
			if (this.approval.contains(approve)) {
				approve.disabled = deny.disabled = false;
			}
		};
		const approve = button('approve', '允许一次', () => decide(true));
		const deny = button('deny', '拒绝', () => decide(false));
		controls.append(approve, deny);
		this.approval.replaceChildren(this.requestTitle, detail, controls);
		this.root.insertBefore(this.approval, this.error);
		this.root.scrollTop = 0;
	}

	private updateRow(task: TeamTask, state: TeamState): void {
		const { id, status, role } = task;
		let item = this.rows.get(id);
		if (!item) {
			item = createRow(id, this.actions, () => this.edit(id));
			this.list.insertBefore(item.row, this.rows.get('summary')?.row ?? this.empty);
			this.rows.set(id, item);
		}
		item.role.textContent = roles[role];
		item.label.textContent = role === 'worker' ? task.title : { planner: '分解需求', reviewer: '独立验证', summary: '主 Agent 汇总' }[role];
		item.label.title = task.title;
		const approval = state.approvals.some(a => a.taskId === id);
		item.status.dataset.status = approval ? 'approval' : status;
		item.status.textContent = approval ? '待确认' : taskStatus[status];
		const info = [task.model, usage(task.usage)];
		if (task.startedAt !== undefined) {
			info.push(Math.max(0, ((task.endedAt ?? Date.now()) - task.startedAt) / 1000).toFixed(1) + ' 秒');
		}
		if (task.attempt > 1) {
			info.push('第 ' + task.attempt + ' 次');
		}
		item.info.textContent = info.join(' · ');
		const lines = role === 'worker' ? [task.goal] : [];
		if (task.paths.length) {
			lines.push('写入范围　' + task.paths.join('、'));
		}
		if (task.dependsOn.length) {
			lines.push('依赖　' + task.dependsOn.map(dep => state.snapshot.tasks.find(t => t.id === dep)?.title || dep).join('、'));
		}
		for (const update of task.supplements) {
			lines.push((update.delivered ? '已送达　' : '待送达　') + update.text);
		}
		for (const tool of state.tools.filter(t => t.taskId === id)) {
			const result = { running: '进行中', done: '完成', error: '失败' }[tool.status];
			lines.push([result, tool.name, tool.path, tool.detail].filter(Boolean).join(' · '));
		}
		if (task.output && role !== 'planner' && role !== 'summary') {
			lines.push(task.output);
		}
		if (task.error && task.output !== task.error) {
			lines.push(task.error);
		}
		const text = lines.join('\n');
		if (item.text.textContent !== text) {
			item.text.textContent = text;
		}
		const active = !state.restored && state.controlled !== false && state.busy && ['queued', 'waiting', 'running'].includes(status);
		item.cancel.disabled = item.cancel.hidden = !active;
		item.supplement.hidden = !active || role === 'summary';
		if (!state.restored && state.controlled !== false && !state.busy && state.snapshot.retryable !== false && ['failed', 'cancelled'].includes(status)) {
			item.retry.disabled = false;
			if (!item.retry.parentNode) {
				item.controls.append(item.retry);
			}
		} else {
			item.retry.disabled = true;
			item.retry.remove();
		}
	}

	private filterList(): void {
		const query = this.search.value.trim().toLowerCase();
		const filter = this.filter.value;
		let found = false;
		for (const { row, status } of this.rows.values()) {
			const value = status.dataset.status!;
			const match = filter === 'all' || (filter === 'active' && value === 'running') ||
				(filter === 'pending' && ['approval', 'waiting', 'queued'].includes(value)) ||
				(filter === 'failed' && ['failed', 'cancelled', 'blocked'].includes(value));
			row.hidden = !match || (!!query && !row.textContent?.toLowerCase().includes(query));
			found ||= !row.hidden;
		}
		this.empty.hidden = found;
	}

	private edit(id?: string): void {
		if (id && (!this.state?.busy || this.state.restored || this.state.controlled === false)) { return; }
		if (this.target) {
			this.drafts.set(this.target, this.draft.value);
		}
		this.target = id;
		this.draft.value = id ? this.drafts.get(id) || '' : '';
		this.followup.hidden = !id;
		if (id) {
			this.fold(false);
			this.note.textContent = '补充给 ' + (id === 'main' ? '主 Agent 汇总' : this.rows.get(id)?.label.textContent);
			this.draft.focus();
		}
	}

	private async send(): Promise<void> {
		const target = this.target;
		const value = this.draft.value;
		if (!value.trim() || !target || this.sending || !this.state?.busy || this.state.restored || this.state.controlled === false) { return; }
		const pending = this.sending = Symbol();
		this.submit.disabled = true;
		let delivered = false;
		try {
			delivered = await this.actions.supplement(target, value.trim());
		} catch { /* Keep the draft if ownership changes or the host disconnects. */ }
		if (this.sending !== pending) { return; }
		this.sending = undefined;
		this.submit.disabled = false;
		if (this.target !== target) {
			if (delivered && this.drafts.get(target) === value) { this.drafts.delete(target); }
			return;
		}
		if (!delivered) {
			this.note.textContent = '未送达，请检查任务状态。';
		} else if (value === this.draft.value) {
			this.draft.value = '';
			this.edit();
		}
	}

	dispose(): void {
		this.root.remove();
		this.sending = undefined;
		this.state = undefined;
		this.rows.clear();
		this.drafts.clear();
	}
}
