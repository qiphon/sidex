/*---------------------------------------------------------------------------------------------
 *  Sidex — The built-in AI panel for Sidex IDE.
 *  A floating view with a persistent bubble and a status bar toggle.
 *--------------------------------------------------------------------------------------------*/

import * as nls from '../../../../nls.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import {
	Extensions as ViewExtensions,
	IViewContainersRegistry,
	IViewsRegistry,
	ViewContainerLocation,
} from '../../../common/views.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { registerAction2, Action2, MenuId } from '../../../../platform/actions/common/actions.js';
import { KeyMod, KeyCode } from '../../../../base/common/keyCodes.js';
import { isLinux } from '../../../../base/common/platform.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { FloatingChat } from './floatingChat.js';
import { SidexChatViewPane } from './sidexChatView.js';
import './sidexChatService.js';
import { scheduleModelUpdates } from './modelUpdates.js';
import type { ModelInvoke } from './modelPreferences.js';
import './inline/codeCommentEditor.js';
import './settings/preferencesActions.js';

export const SIDEX_CHAT_CONTAINER_ID = 'workbench.view.sidexChat';
export const SIDEX_CHAT_VIEW_ID = 'workbench.view.sidexChat.main';

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'sidex.backup.open',
			title: nls.localize2('sidex.backup.open', '云盘备份'),
			tooltip: nls.localize('sidex.backup.tooltip', '管理百度云备份、123 云盘、坚果云、群晖 NAS 和自定义 WebDAV'),
			f1: true,
			menu: { id: MenuId.GlobalActivity, group: '2_configuration', order: 6 },
		});
	}
	async run(): Promise<void> {
		const { SidexSettingsPanel } = await import('./settings/sidexSettingsPanel.js');
		SidexSettingsPanel.getInstance().show('backup');
	}
});

const sidexChatIcon = registerIcon('sidex-chat-icon', Codicon.commentDiscussion, nls.localize('sidexChatIcon', 'Sidex icon'));

const viewContainer = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry).registerViewContainer(
	{
		id: SIDEX_CHAT_CONTAINER_ID,
		title: nls.localize2('sidex', 'Sidex'),
		icon: sidexChatIcon,
		ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [SIDEX_CHAT_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
		hideIfEmpty: false,
		order: -100,
	},
	ViewContainerLocation.Sidex,
	{ isDefault: true, doNotRegisterOpenCommand: true }
);

Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry).registerViews(
	[
		{
			id: SIDEX_CHAT_VIEW_ID,
			name: nls.localize2('sidex', 'Sidex'),
			containerIcon: sidexChatIcon,
			ctorDescriptor: new SyncDescriptor(SidexChatViewPane),
			canToggleVisibility: false,
			canMoveView: false,
			hideByDefault: false,
		},
	],
	viewContainer
);

// Cmd+Shift+I toggles the Sidex panel
registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.toggleSidexChat',
			title: nls.localize2('toggleSidex', 'Toggle Sidex'),
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyI,
				// Ctrl+Shift+I is Format Document in the Linux editor.
				when: isLinux ? EditorContextKeys.editorTextFocus.toNegated() : undefined,
				weight: KeybindingWeight.WorkbenchContrib,
			},
			f1: true,
		});
	}
	async run(): Promise<void> {
		(getWorkbenchContribution(FloatingChat.ID) as FloatingChat).toggle();
	}
});

// Status bar toggle icon (layout-sidebar-right)
registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.sidexStatusBarToggle',
			title: nls.localize2('sidexStatusBarToggle', 'Toggle Sidex'),
		});
	}
	async run(): Promise<void> {
		(getWorkbenchContribution(FloatingChat.ID) as FloatingChat).toggle();
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.toggleSidexBubble',
			title: nls.localize2('toggleSidexBubble', 'SideX: Toggle Chat Bubble'),
			f1: true,
		});
	}

	async run(): Promise<void> {
		(getWorkbenchContribution(FloatingChat.ID) as FloatingChat).toggleBubble();
	}
});

// Register the status bar entries on startup
import { getWorkbenchContribution, IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import './selfCheckContribution.js';
import { Disposable, IDisposable } from '../../../../base/common/lifecycle.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { InlineEditController } from './inline/inlineEditController.js';
import { isCodeEditor } from '../../../../editor/browser/editorBrowser.js';

// Install before the first restored document accepts edits. Do not wait
// for chat, the model server, or the floating panel to be constructed.
class TeamWorkingCopies extends Disposable implements IWorkbenchContribution {
	constructor(@IWorkingCopyService workingCopies: IWorkingCopyService) {
		super();
		// Another process may own a team even if chat has never been opened
		// here. Mirror dirty paths without constructing the model/chat service.
		const native = (globalThis as { __TAURI_INTERNALS__?: { invoke: ModelInvoke } }).__TAURI_INTERNALS__;
		if (native) {
			let syncing = false;
			let changed = false;
			const sync = async () => {
				changed = true;
				if (syncing) { return; }
				syncing = true;
				try {
					while (changed) {
						changed = false;
						const paths = workingCopies.dirtyWorkingCopies.filter(c => c.resource.scheme === 'file').map(c => c.resource.fsPath);
						await native.invoke('team_host_dirty', { paths });
					}
				} catch {
					// A disconnected bridge will reject the next native write.
				} finally {
					syncing = false;
				}
			};
			this._register(workingCopies.onDidChangeDirty(sync));
			void sync();
		}
	}
}
registerWorkbenchContribution2('sidex.teamWorkingCopies', TeamWorkingCopies, WorkbenchPhase.BlockRestore);

class ModelUpdatesContribution implements IWorkbenchContribution {
	private readonly scheduler?: IDisposable;
	constructor() {
		const bridge = (globalThis as { __TAURI_INTERNALS__?: { invoke: ModelInvoke } }).__TAURI_INTERNALS__;
		if (bridge) { this.scheduler = scheduleModelUpdates((cmd, args) => bridge.invoke(cmd, args)); }
	}
	dispose(): void { this.scheduler?.dispose(); }
}

registerWorkbenchContribution2('sidex.modelUpdates', ModelUpdatesContribution, WorkbenchPhase.AfterRestored);

registerWorkbenchContribution2(FloatingChat.ID, FloatingChat, WorkbenchPhase.AfterRestored);

class SidexStatusBarContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'sidex.statusbar';

	constructor(
		@IStatusbarService private readonly statusbarService: IStatusbarService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
	) {
		super();
		// Sidex panel toggle (far right)
		const sidexEntry = statusbarService.addEntry(
			{
				name: nls.localize('sidexToggle', 'Sidex'),
				text: this._sidexIcon(),
				ariaLabel: nls.localize('toggleSidex', 'Toggle Sidex'),
				command: 'workbench.action.sidexStatusBarToggle',
				tooltip: this._sidexTooltip(),
			},
			'sidex.toggle',
			StatusbarAlignment.RIGHT,
			-1000
		);

		// Secondary sidebar toggle (next to Sidex, for Claude Code etc.)
		const auxEntry = statusbarService.addEntry(
			{
				name: nls.localize('auxToggle', 'Secondary Sidebar'),
				text: this._auxIcon(),
				ariaLabel: nls.localize('toggleAux', 'Toggle Secondary Sidebar'),
				command: 'workbench.action.toggleAuxiliaryBar',
				tooltip: this._auxTooltip(),
			},
			'sidex.aux.toggle',
			StatusbarAlignment.RIGHT,
			-999
		);

		// Update icons when visibility changes
		const update = () => {
			sidexEntry.update({
				name: nls.localize('sidexToggle', 'Sidex'),
				text: this._sidexIcon(),
				ariaLabel: nls.localize('toggleSidex', 'Toggle Sidex'),
				command: 'workbench.action.sidexStatusBarToggle',
				tooltip: this._sidexTooltip(),
			});
			auxEntry.update({
				name: nls.localize('auxToggle', 'Secondary Sidebar'),
				text: this._auxIcon(),
				ariaLabel: nls.localize('toggleAux', 'Toggle Secondary Sidebar'),
				command: 'workbench.action.toggleAuxiliaryBar',
				tooltip: this._auxTooltip(),
			});
		};

		this._register(sidexEntry);
		this._register(auxEntry);
		this._register(layoutService.onDidChangePartVisibility(update));
	}

	private _sidexIcon(): string {
		return this.layoutService.isVisible(Parts.SIDEX_PART)
			? '$(sidex-panel-open)'
			: '$(sidex-panel-closed)';
	}

	private _sidexTooltip(): string {
		return this.layoutService.isVisible(Parts.SIDEX_PART) ? 'Hide Sidex' : 'Show Sidex';
	}

	private _auxIcon(): string {
		return this.layoutService.isVisible(Parts.AUXILIARYBAR_PART)
			? '$(layout-sidebar-right)'
			: '$(layout-sidebar-right-off)';
	}

	private _auxTooltip(): string {
		return this.layoutService.isVisible(Parts.AUXILIARYBAR_PART) ? 'Hide Secondary Sidebar' : 'Show Secondary Sidebar';
	}
}

registerWorkbenchContribution2(SidexStatusBarContribution.ID, SidexStatusBarContribution, WorkbenchPhase.AfterRestored);

// Old Haiku-based inline completion — disabled in favor of Sidex Complete (sidexComplete contribution)
// class SidexInlineCompletionContribution implements IWorkbenchContribution {
// 	static readonly ID = 'sidex.inlineCompletion';
// }
// registerWorkbenchContribution2(SidexInlineCompletionContribution.ID, SidexInlineCompletionContribution, WorkbenchPhase.AfterRestored);

// --- CMD+K Inline Edit ---

// One InlineEditController per editor, lazily created
const controllerMap = new WeakMap<object, InlineEditController>();

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'sidex.inlineEdit.activate',
			title: nls.localize2('sidexInlineEdit', 'Sidex: Inline Edit'),
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyCode.KeyK,
				weight: KeybindingWeight.EditorContrib + 100,
				when: EditorContextKeys.editorTextFocus,
			},
			f1: true,
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const codeEditorService = accessor.get(ICodeEditorService);
		const configService = accessor.get(IConfigurationService);
		const editor = codeEditorService.getFocusedCodeEditor();
		if (!editor || !isCodeEditor(editor)) {
			return;
		}

		let controller = controllerMap.get(editor);
		if (!controller) {
			controller = new InlineEditController(editor, configService);
			controllerMap.set(editor, controller);
			// Clean up when editor is disposed
			editor.onDidDispose(() => {
				controller?.dispose();
				controllerMap.delete(editor);
			});
		}

		controller.activate();
	}
});
