/*---------------------------------------------------------------------------------------------
 *  Rules, Skills, Subagents section for SideX Settings panel.
 *  Manage rules, skills, subagent definitions, and slash commands.
 *--------------------------------------------------------------------------------------------*/

import { isAbsolute, join } from '../../../../../../base/common/path.js';
import type { ICommandService } from '../../../../../../platform/commands/common/commands.js';
import type { SettingsSection } from '../sidexSettingsPanel.js';

type TauriInvoke = ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null;

type Scope = 'user' | 'project';
type Kind = 'rules' | 'skills';

interface Customization {
	path: string;
	name: string;
	scope: Scope;
}

interface DirectoryEntry {
	name: string;
	is_dir: boolean;
}

interface HookItem {
	id: string;
	event: string;
	command: string;
	enabled: boolean;
}

type TabFilter = 'all' | Scope;

export class RulesSection implements SettingsSection {
	private _container: HTMLElement | null = null;
	private _invoke: TauriInvoke;
	private _activeTab: TabFilter = 'all';
	private readonly _items: Record<Kind, Customization[]> = { rules: [], skills: [] };
	private readonly _roots: Partial<Record<Scope, string>> = {};
	private readonly _commands = (globalThis as { __sidex_commandService?: ICommandService }).__sidex_commandService;
	private _hooks: HookItem[] = [];
	private _busy = false;
	private _error?: HTMLElement;
	private _dynamicCardsWrapper: HTMLElement | null = null;

	constructor(invoke: TauriInvoke) {
		this._invoke = invoke;
	}

	async render(container: HTMLElement): Promise<void> {
		this._container = container;

		container.innerHTML = '';

		const title = document.createElement('div');
		title.className = 'sidex-settings-section-title';
		title.textContent = 'Rules, Skills & Hooks';
		container.appendChild(title);

		const desc = document.createElement('div');
		desc.className = 'sidex-settings-row-description sidex-settings-section-desc';
		desc.textContent = 'Provide domain-specific knowledge and workflows for the agent';
		container.appendChild(desc);

		// 1. Render Scope & Integration Card (Static)
		this._renderScopeCard(container);

		this._error = document.createElement('div');
		this._error.className = 'sidex-settings-section-desc sidex-settings-model-error';
		this._error.setAttribute('role', 'alert');
		this._error.hidden = true;
		container.appendChild(this._error);

		this._dynamicCardsWrapper = document.createElement('div');
		this._dynamicCardsWrapper.style.cssText = 'display:flex;flex-direction:column;gap:8px;';
		container.appendChild(this._dynamicCardsWrapper);
		await this._loadData();
		this._renderDynamicContent();
	}

	private _renderDynamicContent(): void {
		if (!this._dynamicCardsWrapper) { return; }
		this._dynamicCardsWrapper.replaceChildren();

		// Render Rules Card
		const filteredRules = this._filterItems(this._items.rules);
		this._renderSubsectionCard(this._dynamicCardsWrapper, {
			title: 'Rules',
			description: 'Guide agent behavior (coding standards, practices, conventions)',
			items: filteredRules,
			emptyText: 'No Rules Yet',
			newButtonText: 'New Rule',
			kind: 'rules',
		});

		// Render Skills Card
		const filteredSkills = this._filterItems(this._items.skills);
		this._renderSubsectionCard(this._dynamicCardsWrapper, {
			title: 'Skills',
			description: 'Specialized capabilities that help the agent accomplish specific tasks',
			items: filteredSkills,
			emptyText: 'No Skills Yet',
			newButtonText: 'New Skill',
			kind: 'skills',
		});

		// Render Hooks Card
		this._renderHooksCard(this._dynamicCardsWrapper);
	}

	private async _loadData(): Promise<void> {
		if (!this._invoke) { return; }
		const [project, os, override, hooks] = await Promise.all([
			this._commands?.executeCommand<string>('sidex.preferences.projectRoot').catch(() => undefined),
			this._invoke('get_os_info').catch(() => null) as Promise<{ homedir?: string } | null>,
			this._invoke('get_env', { key: 'SIDEX_HOME' }).catch(() => null) as Promise<string | null>,
			this._invoke('hooks_list').catch(() => null) as Promise<HookItem[] | null>,
		]);
		if (Array.isArray(hooks)) { this._hooks = hooks; }
		if (project && isAbsolute(project)) { this._roots.project = join(project, '.sidex'); }
		// Match the agent's SIDEX_HOME override and never pass a literal tilde to native file I/O.
		const home = os?.homedir;
		if (override && isAbsolute(override)) {
			this._roots.user = override;
		} else if (home && isAbsolute(home)) {
			if (!override) { this._roots.user = join(home, '.sidex'); }
			else if (/^~([\\/]|$)/.test(override)) { this._roots.user = join(home, override.slice(2)); }
		}

		await Promise.all((['rules', 'skills'] as const).map(async kind => {
			const [projectItems, userItems] = await Promise.all([
				this._list(kind, 'project'), this._list(kind, 'user')
			]);
			this._items[kind] = [...projectItems, ...userItems];
		}));
	}

	private async _list(kind: Kind, scope: Scope): Promise<Customization[]> {
		const root = this._roots[scope];
		if (!this._invoke || !root) { return []; }
		const dir = join(root, kind);
		const items: Customization[] = [];
		try {
			if (!await this._invoke('exists', { path: dir })) { return []; }
			const entries = await this._invoke('read_dir', { path: dir }) as DirectoryEntry[];
			for (const entry of entries) {
				const path = join(dir, entry.name);
				if (entry.is_dir) {
					if (kind !== 'skills') { continue; }
					const skill = join(path, 'SKILL.md');
					if (await this._invoke('exists', { path: skill })) {
						items.push({ path: skill, name: entry.name, scope });
					}
				} else if (entry.name.endsWith('.md') || (kind === 'rules' && entry.name.endsWith('.mdc'))) {
					items.push({ path, name: entry.name.replace(/\.mdc?$/, ''), scope });
				}
			}
		} catch (error) {
			this._showError(`Could not read ${dir}. ${String(error)}`);
		}
		return items;
	}

	private _renderScopeCard(container: HTMLElement): void {
		const card = document.createElement('div');
		card.className = 'sidex-settings-card';

		// Row 1: Rules Scope Segmented Selector
		const scopeRow = this._createRow(card, 'Rules scope', 'Filter rules and skills by user or project scope');
		this._addScopeSegmentedControl(scopeRow);

		// Row 2: Include third-party integrations
		const integrateRow = this._createRow(card, 'Include third-party Plugins, Skills, and other configs', 'Auto import from other tools');
		this._addToggle(integrateRow, true, 'sidex.rules.includeThirdParty');

		container.appendChild(card);
	}

	private _addScopeSegmentedControl(row: HTMLElement): void {
		const control = document.createElement('div');
		control.className = 'sidex-settings-segmented-control';

		const tabs: { id: TabFilter; label: string }[] = [
			{ id: 'all', label: 'All' },
			{ id: 'user', label: 'User' },
			{ id: 'project', label: 'Project' },
		];

		for (const tab of tabs) {
			const btn = document.createElement('button');
			btn.className = 'sidex-settings-segment-btn';
			btn.textContent = tab.label;

			if (tab.id === this._activeTab) {
				btn.classList.add('active');
			}

			btn.addEventListener('click', () => {
				this._activeTab = tab.id;
				if (this._error) { this._error.hidden = true; }
				
				// Update active button styles on the fly without re-creating Card 1!
				const buttons = control.querySelectorAll('.sidex-settings-segment-btn');
				buttons.forEach(b => {
					b.classList.remove('active');
				});
				btn.classList.add('active');

				this._renderDynamicContent();
			});
			control.appendChild(btn);
		}

		row.querySelector('.sidex-settings-row-action')!.appendChild(control);
	}

	private _renderSubsectionCard(container: HTMLElement, opts: {
		title: string;
		description: string;
		items: Customization[];
		emptyText: string;
		newButtonText: string;
		kind: Kind;
	}): void {
		const card = document.createElement('div');
		card.className = 'sidex-settings-card';

		// Create Header Row
		const headerRow = this._createRow(card, opts.title, opts.description);
		const newBtn = document.createElement('button');
		newBtn.className = 'sidex-settings-btn';
		newBtn.textContent = opts.newButtonText;
		newBtn.addEventListener('click', () => void this._open(newBtn, opts.kind));
		headerRow.querySelector('.sidex-settings-row-action')!.appendChild(newBtn);

		// List items
		if (opts.items.length === 0) {
			const empty = document.createElement('div');
			empty.className = 'sidex-settings-empty-state';
			empty.textContent = opts.emptyText;
			card.appendChild(empty);
		} else {
			for (const item of opts.items) {
				const row = this._createRow(card, item.name, item.scope === 'project' ? 'Project' : 'User');
				const action = row.querySelector('.sidex-settings-row-action')!;
				const editBtn = document.createElement('button');
				editBtn.className = 'sidex-settings-btn';
				editBtn.textContent = 'Edit';
				editBtn.addEventListener('click', () => void this._open(editBtn, opts.kind, item));
				action.appendChild(editBtn);
			}
		}

		container.appendChild(card);
	}

	private _renderHooksCard(container: HTMLElement): void {
		const card = document.createElement('div');
		card.className = 'sidex-settings-card';

		// Create Header Row
		this._createRow(card, 'Hooks', 'Lifecycle hooks that trigger on agent events');

		if (this._hooks.length === 0) {
			const empty = document.createElement('div');
			empty.className = 'sidex-settings-empty-state';
			empty.textContent = 'No hooks configured. Manage hooks in the Hooks settings section.';
			card.appendChild(empty);
		} else {
			for (const hook of this._hooks) {
				const row = this._createRow(card, hook.event, hook.command);
				const action = row.querySelector('.sidex-settings-row-action')!;
				const statusEl = document.createElement('span');
				statusEl.style.cssText = 'font-size:11px;color:var(--vscode-descriptionForeground);font-weight:500;';
				statusEl.textContent = hook.enabled ? 'Enabled' : 'Disabled';
				action.appendChild(statusEl);
			}
		}

		container.appendChild(card);
	}

	private _filterItems<T extends { scope: string }>(items: T[]): T[] {
		if (this._activeTab === 'all') { return items; }
		return items.filter(i => i.scope === this._activeTab);
	}

	private _showError(message: string): void {
		if (!this._error) { return; }
		this._error.textContent = message;
		this._error.hidden = false;
		this._error.scrollIntoView({ block: 'nearest' });
	}

	private async _create(kind: Kind): Promise<Customization> {
		if (!this._invoke) { throw new Error('Creating rules and skills requires the SideX desktop app.'); }
		const scope = this._activeTab === 'user' ? 'user' : 'project';
		const root = this._roots[scope];
		if (!root) {
			throw new Error(scope === 'project'
				? 'Open a folder or select User to create a personal rule or skill.'
				: 'Could not locate the SideX user directory.');
		}

		const dir = join(root, kind);
		const name = `new-${kind === 'rules' ? 'rule' : 'skill'}-${Date.now()}`;
		const path = join(dir, name + '.md');
		const content = kind === 'rules'
			? '---\ndescription: New rule\nglobs: \n---\n\n# Rule Name\n\nDescribe your rule here.\n'
			: `---\nname: ${name}\ndescription: Describe when to use this skill\nuser-invocable: true\n---\n\n# Skill Name\n\nDescribe the steps here.\n`;
		await this._invoke('mkdir', { path: dir, recursive: true });
		if (await this._invoke('exists', { path })) { throw new Error('File already exists. Try again.'); }
		await this._invoke('write_file', { path, content });
		return { path, name, scope };
	}

	private async _open(button: HTMLButtonElement, kind: Kind, item?: Customization): Promise<void> {
		if (this._busy) { return; }
		this._busy = true;
		button.disabled = true;
		if (this._error) { this._error.hidden = true; }
		let created: Customization | undefined;
		try {
			if (!this._commands) { throw new Error('The editor is not ready. Try again.'); }
			const file = item ?? (created = await this._create(kind));
			if (!this._container) { return; }
			await this._commands.executeCommand('sidex.preferences.openCustomization', file.path);
		} catch (error) {
			// Keep a successful write accessible via Edit even when the editor could not open.
			if (created) {
				this._items[kind].push(created);
				this._renderDynamicContent();
			}
			this._showError(created ? `Created ${created.path}, but could not open it. ${String(error)}` : String(error));
		} finally {
			button.disabled = false;
			this._busy = false;
		}
	}

	private _createRow(parent: HTMLElement, label: string, description?: string): HTMLElement {
		const row = document.createElement('div');
		row.className = 'sidex-settings-row';

		const left = document.createElement('div');
		const lbl = document.createElement('div');
		lbl.className = 'sidex-settings-row-label';
		lbl.textContent = label;
		left.appendChild(lbl);

		if (description) {
			const desc = document.createElement('div');
			desc.className = 'sidex-settings-row-description';
			desc.textContent = description;
			left.appendChild(desc);
		}
		row.appendChild(left);

		const action = document.createElement('div');
		action.className = 'sidex-settings-row-action';
		row.appendChild(action);

		parent.appendChild(row);
		return row;
	}

	private _addToggle(row: HTMLElement, initialState: boolean, settingKey: string): HTMLElement {
		const toggle = document.createElement('div');
		toggle.className = 'sidex-settings-toggle' + (initialState ? ' on' : '');

		if (this._invoke) {
			this._invoke('settings_get', { section: settingKey }).then((val) => {
				if (val === true) { toggle.classList.add('on'); }
				else if (val === false) { toggle.classList.remove('on'); }
			}).catch(() => {});
		}

		toggle.addEventListener('click', () => {
			toggle.classList.toggle('on');
			const value = toggle.classList.contains('on');
			if (this._invoke) {
				this._invoke('settings_update', { key: settingKey, value: JSON.stringify(value), scope: 'user' }).catch(() => {});
			}
		});
		row.querySelector('.sidex-settings-row-action')!.appendChild(toggle);
		return toggle;
	}

	dispose(): void {
		this._container = null;
		this._dynamicCardsWrapper = null;
		this._error = undefined;
	}
}
