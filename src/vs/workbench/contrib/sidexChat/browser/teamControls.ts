import { Disposable } from '../../../../base/common/lifecycle.js';
import type { ISidexChatService } from './sidexChatService.js';
import { RunningTeams } from './runningTeams.js';
import { TeamCards } from './teamCards.js';
import { teamGoal, type TeamMode } from './teamTransport.js';
import type { TeamSettings } from './teamSession.js';
import './media/teamControls.css';

interface Template extends TeamSettings {
	name: string;
	brief: string;
}

const defaults: Template = { name: '默认分工', concurrency: 2, budgetUSD: 0, isolated: false, brief: '' };
const templateKey = 'sidex.team.templates';

function loadTemplates(): Template[] {
	try {
		const saved = JSON.parse(localStorage.getItem(templateKey) || '[]');
		if (Array.isArray(saved)) { return saved.filter(t => t && typeof t.name === 'string'); }
	} catch { /* optional */ }
	return [];
}

export class TeamControls extends Disposable {
	private readonly mode = document.createElement('select');
	private readonly config = document.createElement('div');
	private readonly worker = document.createElement('select');
	private readonly reviewer = document.createElement('select');
	private readonly concurrency = document.createElement('input');
	private readonly budget = document.createElement('input');
	private readonly isolated = document.createElement('input');
	private readonly brief = document.createElement('textarea');
	private readonly note = document.createElement('div');
	private readonly configureModel = document.createElement('button');
	private readonly toggle = document.createElement('button');
	private readonly summary = document.createElement('span');

	constructor(parent: HTMLElement, private readonly service: ISidexChatService, open: (cwd: string, path: string, turn: string, before?: string) => void) {
		super();
		const teams = service.teams;
		const directory = this._register(new RunningTeams(parent, service));
		const cards = this._register(new TeamCards(parent, {
			cancel: id => teams.active?.cancel(id),
			retry: id => { if (!service.isStreaming) { teams.retry(id); } },
			supplement: (id, text) => teams.active?.supplement(id, text) ?? false,
			openFile: async path => {
				const state = teams.state;
				if (!state || state.controlled === false) { return; }
				let before: string | undefined;
				try {
					before = await teams.active?.original(path);
				} catch { /* An expired comparison can still open the current file. */ }
				if (teams.state?.id === state.id && teams.state.controlled !== false && teams.state.files.includes(path)) {
					open(state.cwd, path, state.id, before);
				}
			},
		}));
		const bar = document.createElement('div');
		bar.className = 'sc-team-bar';
		this.mode.className = 'sc-team-mode';
		this.mode.setAttribute('aria-label', '协作方式');
		for (const [label, value] of [['自动分工', 'auto'], ['单 Agent', 'single'], ['多 Agent', 'team']]) {
			this.mode.add(new Option(label, value));
		}
		this.mode.title = '自动分工会把并行任务、开发与回归测试组合交给多个 Agent';
		this.configureModel.className = 'sc-team-model-settings';
		this.configureModel.textContent = '启用模型';
		this.configureModel.hidden = true;
		this.configureModel.onclick = async () => {
			const { SidexSettingsPanel } = await import('./settings/sidexSettingsPanel.js');
			SidexSettingsPanel.getInstance().show('models');
		};
		this.toggle.className = 'sc-team-configure';
		this.toggle.textContent = '协作设置';
		this.toggle.setAttribute('aria-expanded', 'false');
		this.toggle.onclick = () => this.showSettings(this.config.hidden);
		const background = document.createElement('button');
		background.className = 'sc-team-background';
		const pending = () => teams.running.find(t => t.pending && (!t.active || !t.isOwner));
		background.onclick = () => {
			const review = pending();
			if (review) {
				void directory.open(review.session, review.turn);
				return;
			}
			const other = teams.background.find(r => !r.state.busy) ?? teams.background[0];
			if (other) { service.loadSession(other.session); }
		};
		this.note.className = 'sc-team-notice';
		this.note.setAttribute('role', 'status');
		this.config.className = 'sc-team-options';
		this.config.hidden = this.note.hidden = true;
		this.mode.onchange = () => this.describe();
		bar.append(this.mode, this.summary, background, this.configureModel, this.toggle);
		parent.append(this.config, this.note, bar);
		this.buildSettings();
		const refresh = () => {
			directory.update();
			cards.update(teams.state);
			const review = pending();
			background.hidden = !review && !teams.background.some(r => !r.state.busy);
			background.textContent = review ? (review.isOwner ? '待审批' : '接管审批') : '查看后台结果';
			this.mode.disabled = service.isStreaming || !!teams.state?.busy;
		};
		this._register(teams.onChange(refresh));
		this._register(service.onDidChangeStreaming(running => {
			this.mode.disabled = running;
			if (running) { this.showSettings(false); }
		}));
		this._register(service.onDidChangeModels(() => this.models()));
		refresh();
	}

	private showSettings(open: boolean): void {
		this.config.hidden = !open;
		this.toggle.setAttribute('aria-expanded', String(open));
	}

	private describe(): void {
		this.summary.textContent = this.mode.value === 'single' ? '独立执行' : '并发 ' + this.concurrency.value +
			(this.isolated.checked ? ' · 独立工作树' : '') + (this.budget.valueAsNumber > 0 ? ' · $' + this.budget.value : '');
		this.note.hidden = this.mode.value === 'single';
		this.note.textContent = this.mode.value === 'auto' ? '复杂请求会自动分工，可能增加费用。可在协作设置中限制预算。' :
			'多 Agent 会增加模型调用与费用，可在协作设置中限制预算。';
	}

	private models(): void {
		if (this.service.availableModels.length) { this.configureModel.hidden = true; }
		for (const select of [this.worker, this.reviewer]) {
			const saved = select.value;
			select.replaceChildren(new Option('跟随主模型', ''));
			for (const model of this.service.availableModels) {
				const option = new Option(model.name || model.id, model.id);
				option.title = model.id;
				select.add(option);
			}
			select.value = saved;
			if (select.selectedIndex < 0) { select.selectedIndex = 0; }
		}
	}

	private buildSettings(): void {
		const field = (label: string, control: HTMLElement) => {
			const row = document.createElement('label');
			row.textContent = label;
			row.append(control);
			this.config.append(row);
		};
		const presets = document.createElement('select');
		field('团队模板', presets);
		const name = document.createElement('input');
		name.placeholder = '新模板名称';
		name.maxLength = 48;
		field('模板名称', name);
		this.worker.className = 'sc-team-worker-model';
		field('执行模型', this.worker);
		field('审查模型', this.reviewer);
		this.models();
		this.concurrency.type = this.budget.type = 'number';
		this.concurrency.min = '1';
		this.concurrency.max = '8';
		this.budget.min = '0';
		this.budget.step = '0.01';
		field('并发数', this.concurrency);
		field('预算（美元）', this.budget);
		this.isolated.type = 'checkbox';
		field('独立工作树', this.isolated);
		this.brief.maxLength = 2000;
		this.brief.placeholder = '例如分别检查前端与原生层，最后交叉验证';
		field('分工要求', this.brief);
		const hint = document.createElement('p');
		hint.textContent = '预算 0 表示不限。按服务返回费用停止后续请求，已发出请求可能超额。独立工作树从 HEAD 创建新分支，不含未提交更改，保留在本地。模型覆盖可能将上下文发送到不同服务。';
		const actions = document.createElement('div');
		const save = document.createElement('button');
		const remove = document.createElement('button');
		save.textContent = '保存模板';
		remove.textContent = '删除模板';
		actions.append(save, remove);
		this.config.append(hint, actions);
		const refresh = (selected = '') => {
			const templates = loadTemplates();
			presets.replaceChildren(new Option(defaults.name, ''));
			for (const t of templates) { presets.add(new Option(t.name, t.name)); }
			presets.value = selected;
			remove.disabled = !selected;
			const current = templates.find(t => t.name === selected) ?? defaults;
			name.value = selected;
			this.worker.value = current.workerModel ?? '';
			this.reviewer.value = current.reviewerModel ?? '';
			this.concurrency.value = String(current.concurrency);
			this.budget.value = String(current.budgetUSD);
			this.isolated.checked = current.isolated;
			this.brief.value = current.brief;
			this.describe();
			if (this.worker.selectedIndex < 0 || this.reviewer.selectedIndex < 0) {
				this.note.hidden = false;
				this.note.textContent = '模板中有模型不可用，请重新选择。';
			}
		};
		refresh();
		presets.onchange = () => refresh(presets.value);
		this.concurrency.onchange = this.budget.onchange = this.isolated.onchange = () => this.describe();
		save.onclick = () => {
			const key = name.value.trim();
			if (!key) { name.focus(); return; }
			if (!this.valid()) { return; }
			const next = loadTemplates().filter(t => t.name !== key);
			next.push({ ...this.settings(), name: key, brief: this.brief.value });
			localStorage.setItem(templateKey, JSON.stringify(next));
			refresh(key);
		};
		remove.onclick = () => {
			localStorage.setItem(templateKey, JSON.stringify(loadTemplates().filter(t => t.name !== presets.value)));
			refresh();
		};
	}

	private valid(): boolean {
		if (!this.budget.value || !this.concurrency.value || !this.budget.checkValidity() || !this.concurrency.checkValidity()
			|| this.worker.selectedIndex < 0 || this.reviewer.selectedIndex < 0) {
			this.showSettings(true);
			this.note.hidden = false;
			this.note.textContent = '请选择可用模型，并设置 1 到 8 的整数并发数和非负预算。';
			return false;
		}
		return true;
	}

	private settings(): TeamSettings {
		return {
			concurrency: this.concurrency.valueAsNumber, budgetUSD: this.budget.valueAsNumber,
			workerModel: this.worker.value || undefined, reviewerModel: this.reviewer.value || undefined,
			isolated: this.isolated.checked,
		};
	}

	async submit(full: string, raw: string, comments: string): Promise<boolean> {
		if (!this.service.availableModels.some(model => model.id === this.service.serverModel)) {
			this.configureModel.hidden = false;
			this.service.refreshModels();
			return false;
		}
		const goal = teamGoal(this.mode.value as TeamMode, raw);
		if (goal === undefined) {
			if (comments) { return this.service.sendCodeComments(full, comments); }
			this.service.sendMessage(full);
			return true;
		}
		if (!this.valid()) { return false; }
		const text = raw !== goal ? full.replace(raw, () => goal) : full;
		const brief = this.brief.value.trim();
		return this.service.sendTeam(brief ? text + '\n\n分工要求\n' + brief : text, comments, this.settings());
	}
}
