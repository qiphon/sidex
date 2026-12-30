/*---------------------------------------------------------------------------------------------
 *  General section for SideX Settings panel.
 *  Renders using VS Code settings-editor row structure for 1:1 parity.
 *--------------------------------------------------------------------------------------------*/

import { readModelPreferences } from '../../modelPreferences.js';
import type { SettingsSection } from '../sidexSettingsPanel.js';
import { createCustomDropdown } from '../sidexSettingsStyles.js';

type TauriInvoke = ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null;

interface SettingsData {
	[key: string]: unknown;
}

export class GeneralSection implements SettingsSection {
	private _container: HTMLElement | null = null;
	private _invoke: TauriInvoke;
	private _settings: SettingsData = {};
	private _modelRow?: HTMLElement;
	private _modelRevision = 0;
	private readonly _onModelsChanged = () => void this._refreshModelRow();
	private _modelDropdown?: AbortController;

	constructor(invoke: TauriInvoke) {
		this._invoke = invoke;
	}

	async render(container: HTMLElement): Promise<void> {
		this._container = container;

		this._createSectionTitle(container, 'General');
		const card = this._createCard(container);
		this._modelRow = this._createRow(card, 'Default AI Model', 'Loading enabled models…');
		window.addEventListener('sidex-models-changed', this._onModelsChanged);
		await this._refreshModelRow();
		if (!this._container) { return; }

		// 2. Default Agent Mode
		this._addSelectRow(
			card,
			'Default Agent Mode',
			'Set the default agent capability when starting a new workspace task.',
			[
				{ value: 'agent', label: 'Agent' },
				{ value: 'plan', label: 'Plan' },
				{ value: 'ask', label: 'Ask' }
			],
			this._getSetting('defaultAgent', 'agent') as string,
			'sidex.general.defaultAgent'
		);

		// 3. Auto Scroll
		this._addToggleRow(
			card,
			'Auto scroll on message',
			'Automatically scroll the conversation viewport down when a new message is received.',
			'sidex.general.autoScroll',
			this._getSetting('autoScroll', true) as boolean
		);
	}

	public renderPreferences(container: HTMLElement): void {
		this._renderPreferences(container);
	}

	public renderLayout(container: HTMLElement): void {
		this._renderLayout(container);
	}

	public renderNotifications(container: HTMLElement): void {
		this._renderNotifications(container);
	}

	public renderPrivacy(container: HTMLElement): void {
		this._renderPrivacy(container);
	}

	private _renderPreferences(container: HTMLElement): void {
		this._createSectionTitle(container, 'Preferences');
		const card = this._createCard(container);

		const editorRow = this._createRow(card, 'Editor Settings', 'Customize editor appearance and behavior');
		this._addButton(editorRow, 'Open', () => {
			this._runPreference('sidex.preferences.openEditor');
		});

		const kbRow = this._createRow(card, 'Keyboard Shortcuts', 'Customize keybindings');
		this._addButton(kbRow, 'Open', () => {
			this._runPreference('sidex.preferences.openKeybindings');
		});

		const importRow = this._createRow(card, 'Import Settings from VS Code', 'Import your existing configuration');
		this._addButton(importRow, 'Import', () => {
			this._runPreference('sidex.preferences.importSettings');
		});

		const resetRow = this._createRow(card, 'Reset Don\'t Ask Again Dialogs', 'Show previously dismissed dialogs');
		this._addButton(resetRow, 'Show', () => {
			this._runPreference('sidex.preferences.resetDialogs');
		});
	}

	private _preferencePending = false;
	private async _runPreference(id: string): Promise<void> {
		if (this._preferencePending) { return; }
		this._preferencePending = true;
		try {
			const service = (globalThis as any).__sidex_commandService;
			if (!service) { throw new Error('Workbench command service unavailable'); }
			await service.executeCommand(id);
		} catch (error) {
			this._showToast(error instanceof Error ? error.message : 'Preference action failed');
		} finally {
			this._preferencePending = false;
		}
	}

	private _renderLayout(container: HTMLElement): void {
		this._createSectionTitle(container, 'Layout');
		const card = this._createCard(container);

		this._addSelectRow(card, 'Window Layout', 'Choose default window arrangement',
			['Editor', 'Agent'], this._getSetting('windowLayout', 'Editor') as string, 'sidex.general.windowLayout');

		this._addSelectRow(card, 'Conversation Density', 'Adjust chat message spacing',
			['Compact', 'Comfortable', 'Spacious'], this._getSetting('conversationDensity', 'Comfortable') as string, 'sidex.general.conversationDensity');

		this._addToggleRow(card, 'Title Bar', 'Show the window title bar',
			'sidex.general.titleBar', this._getSetting('titleBar', true) as boolean);

		this._addToggleRow(card, 'Status Bar', 'Show the status bar at the bottom',
			'sidex.general.statusBar', this._getSetting('statusBar', true) as boolean);

		this._addSelectRow(card, 'Review Control Location', 'Where to show review controls',
			['Gutter', 'Toolbar', 'Both'], this._getSetting('reviewControlLocation', 'Gutter') as string, 'sidex.general.reviewControlLocation');

		this._addToggleRow(card, 'Auto-hide editor when empty', 'Collapse editor panel if no tabs are open',
			'sidex.general.autoHideEditor', this._getSetting('autoHideEditor', false) as boolean);

		const tabsRow = this._addToggleRow(card, 'Open chat as editor tabs', '',
			'sidex.general.chatAsTabs', this._getSetting('chatAsTabs', false) as boolean);
		const badge = document.createElement('span');
		badge.className = 'sidex-settings-new-badge';
		badge.textContent = 'NEW';
		tabsRow.querySelector('.sidex-settings-row-label')!.appendChild(badge);
	}

	private _renderNotifications(container: HTMLElement): void {
		this._createSectionTitle(container, 'Notifications');
		const card = this._createCard(container);

		this._addToggleRow(card, 'System Notifications', 'Show OS-level notifications',
			'sidex.general.systemNotifications', this._getSetting('systemNotifications', true) as boolean);

		this._addToggleRow(card, 'Menu Bar Icon', 'Show icon in the system tray/menu bar',
			'sidex.general.menuBarIcon', this._getSetting('menuBarIcon', true) as boolean);

		this._addToggleRow(card, 'Completion Sound', 'Play a sound when operations complete',
			'sidex.general.completionSound', this._getSetting('completionSound', false) as boolean);
	}

	private _renderPrivacy(container: HTMLElement): void {
		this._createSectionTitle(container, 'Privacy');
		const card = this._createCard(container);
		this._addToggleRow(card,
			'Data Sharing',
			'Help improve SideX by sharing anonymous usage data. No code or personal information is ever collected.',
			'sidex.general.dataSharing', this._getSetting('dataSharing', true) as boolean);
	}

	private async _refreshModelRow(): Promise<void> {
		const revision = ++this._modelRevision;
		const { names, enabled, defaultId, general } = await readModelPreferences(this._invoke);
		if (!this._modelRow || revision !== this._modelRevision) { return; }
		if (general && typeof general === 'object') { this._settings = general; }
		const row = this._modelRow;
		const description = row.querySelector<HTMLElement>('.sidex-settings-row-description')!;
		const action = row.querySelector<HTMLElement>('.sidex-settings-row-action')!;
		action.replaceChildren();
		this._modelDropdown?.abort();
		if (!enabled?.length || !defaultId) {
			description.textContent = 'Enable a model in Models to choose a default for new conversations.';
			this._addButton(row, 'Configure Models', () => {
				window.dispatchEvent(new CustomEvent('sidex-settings-navigate', { detail: 'models' }));
			});
			return;
		}

		description.textContent = 'Choose an enabled model for new conversations.';
		const options = enabled.map(id => {
			const name = names.get(id);
			return { value: id, label: name && name !== id ? `${name} (${id})` : id };
		});
		this._modelDropdown = new AbortController();
		const picker = createCustomDropdown(options, defaultId, async value => {
			if (!this._invoke) { return; }
			picker.inert = true;
			try {
				await this._invoke('settings_update', { key: 'sidex.general.defaultModel', value, scope: 'user' });
				window.dispatchEvent(new CustomEvent('sidex-default-model-changed', { detail: value }));
			} catch {
				this._showToast('Could not save the default model. Try again.');
				await this._refreshModelRow();
			} finally {
				picker.inert = false;
			}
		}, this._modelDropdown.signal);
		picker.classList.add('sidex-default-model');
		action.appendChild(picker);
	}

	// --- Helpers ---

	private _getSetting(key: string, defaultValue: unknown): unknown {
		return this._settings[key] ?? defaultValue;
	}

	private _saveSetting(key: string, value: unknown): void {
		if (!this._invoke) { return; }
		this._invoke('settings_update', { key, value: JSON.stringify(value), scope: 'user' }).then(() => {
			window.dispatchEvent(new CustomEvent('sidex-settings-changed'));
		}).catch(() => {});
	}

	private _showToast(message: string): void {
		const existing = document.querySelector('.sidex-settings-toast');
		if (existing) { existing.remove(); }

		const toast = document.createElement('div');
		toast.className = 'sidex-settings-toast';
		toast.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);padding:8px 16px;border-radius:6px;font-size:12px;z-index:10000;';
		toast.style.background = 'var(--vscode-notifications-background)';
		toast.style.color = 'var(--vscode-notifications-foreground)';
		toast.style.border = '1px solid var(--vscode-widget-border)';
		toast.style.boxShadow = 'var(--vscode-shadow-xl)';
		toast.textContent = message;
		document.body.appendChild(toast);
		setTimeout(() => toast.remove(), 3000);
	}

	private _createSectionTitle(parent: HTMLElement, text: string): void {
		const title = document.createElement('div');
		title.className = 'sidex-settings-section-title';
		title.textContent = text;
		parent.appendChild(title);
	}

	private _createCard(parent: HTMLElement): HTMLElement {
		const card = document.createElement('div');
		card.className = 'sidex-settings-card';
		parent.appendChild(card);
		return card;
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

	private _addButton(row: HTMLElement, text: string, onClick: () => void): void {
		const btn = document.createElement('button');
		btn.className = 'sidex-settings-btn';
		btn.textContent = text;
		btn.addEventListener('click', onClick);
		row.querySelector('.sidex-settings-row-action')!.appendChild(btn);
	}

	private _addToggleRow(parent: HTMLElement, label: string, description: string, settingKey: string, initialState: boolean): HTMLElement {
		const row = this._createRow(parent, label, description);
		const toggle = document.createElement('div');
		toggle.className = 'sidex-settings-toggle' + (initialState ? ' on' : '');
		toggle.setAttribute('role', 'checkbox');
		toggle.setAttribute('aria-checked', String(initialState));
		toggle.setAttribute('aria-label', label);
		toggle.tabIndex = 0;
		toggle.addEventListener('click', () => {
			const isOn = toggle.classList.toggle('on');
			toggle.setAttribute('aria-checked', String(isOn));
			this._saveSetting(settingKey, isOn);
		});
		row.querySelector('.sidex-settings-row-action')!.appendChild(toggle);
		return row;
	}

	private _addSelectRow(parent: HTMLElement, label: string, description: string, options: any[], currentValue: string, settingKey: string): HTMLElement {
		const row = this._createRow(parent, label, description);
		const dropdown = createCustomDropdown(options, currentValue, (newValue) => {
			this._saveSetting(settingKey, newValue);
		});
		row.querySelector('.sidex-settings-row-action')!.appendChild(dropdown);
		return row;
	}

	dispose(): void {
		window.removeEventListener('sidex-models-changed', this._onModelsChanged);
		this._modelDropdown?.abort();
		this._modelRow = undefined;
		this._container = null;
	}
}
