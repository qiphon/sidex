import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IDialogService, IFileDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IStorageService, StorageScope } from '../../../../../platform/storage/common/storage.js';
import { IConfigurationService, ConfigurationTarget } from '../../../../../platform/configuration/common/configuration.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { parse, ParseError } from '../../../../../base/common/json.js';
import { IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { planImport, applyImport } from './preferencesImport.js';
import { URI } from '../../../../../base/common/uri.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';

const dismissed = [
	{ id: 'learnMoreDirtyWriteError', scope: StorageScope.APPLICATION },
	{ id: 'terminalConfigHelper/launchRecommendationsIgnore', scope: StorageScope.APPLICATION },
	{ id: 'ignoreEnospcError', scope: StorageScope.WORKSPACE },
	{ id: 'workspaces.dontPromptToOpen', scope: StorageScope.WORKSPACE },
];

async function closePanel(): Promise<void> {
	const { SidexSettingsPanel } = await import('./sidexSettingsPanel.js');
	SidexSettingsPanel.getInstance().close();
}

// Match the workspace root used by SideX chat, even before the chat view has loaded.
CommandsRegistry.registerCommand('sidex.preferences.projectRoot', accessor => {
	const folder = accessor.get(IWorkspaceContextService).getWorkspace().folders[0]?.uri;
	return folder?.scheme === 'file' ? folder.fsPath : undefined;
});

CommandsRegistry.registerCommand('sidex.preferences.pickCustomization', async (accessor, kind: string) => {
	const file = kind === 'hooks';
	const selected = await accessor.get(IFileDialogService).showOpenDialog({
		title: file ? 'Choose a trusted hooks file' : `Choose your ${kind} folder`,
		canSelectFiles: file,
		canSelectFolders: !file,
		canSelectMany: false,
		filters: file ? [{ name: 'Hooks', extensions: ['json'] }] : undefined,
	});
	return selected?.[0]?.fsPath;
});

CommandsRegistry.registerCommand('sidex.preferences.openCustomization', async (accessor, path: string) => {
	const editors = accessor.get(IEditorService);
	const group = accessor.get(IEditorGroupsService).mainPart.activeGroup;
	const pane = await editors.openEditor({ resource: URI.file(path), options: { pinned: true } }, group);
	if (!pane) { throw new Error('Could not open ' + path); }
	await closePanel();
	pane.focus();
});

for (const [id, delegate] of [
	['sidex.preferences.openEditor', 'workbench.action.openSettings2'],
	['sidex.preferences.openKeybindings', 'workbench.action.openGlobalKeybindings']
] as const) {
	CommandsRegistry.registerCommand(id, async accessor => {
		const commands = accessor.get(ICommandService);
		const groups = accessor.get(IEditorGroupsService);
		const log = accessor.get(ILogService);
		await closePanel();
		log.info('[SideX-Preferences] Open ' + delegate);
		await commands.executeCommand(delegate, { groupId: groups.mainPart.activeGroup.id });
	});
}

CommandsRegistry.registerCommand('sidex.preferences.resetDialogs', async accessor => {
	const storage = accessor.get(IStorageService);
	const dialogs = accessor.get(IDialogService);
	const notifications = accessor.get(INotificationService);
	const log = accessor.get(ILogService);
	const hidden = dismissed.filter(item => storage.getBoolean(item.id, item.scope));
	if (!hidden.length) {
		notifications.info('No supported dismissed dialogs to reset.');
		return;
	}
	await closePanel();
	const confirmation = await dialogs.confirm({ message: 'Restore ' + hidden.length + ' dismissed dialogs?', detail: hidden.map(item => item.id).join('\n') });
	if (!confirmation.confirmed) { return; }
	for (const item of hidden) {
		storage.remove(item.id, item.scope);
	}
	log.info('[SideX-Preferences] Restored ' + hidden.length + ' dismissed dialogs');
	notifications.info('Dismissed dialogs will appear when next triggered.');
});

// Initial import supports portable editor preferences only. Never import
// arbitrary executable configuration, secrets, or workspace trust.
CommandsRegistry.registerCommand('sidex.preferences.importSettings', async accessor => {
	const fileDialog = accessor.get(IFileDialogService);
	const files = accessor.get(IFileService);
	const configuration = accessor.get(IConfigurationService);
	const dialogs = accessor.get(IDialogService);
	const notifications = accessor.get(INotificationService);
	const log = accessor.get(ILogService);
	await closePanel();
	const selected = await fileDialog.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: [{ name: 'VS Code settings', extensions: ['json', 'jsonc'] }] });
	if (!selected?.length) { return; }
	const file = await files.readFile(selected[0], { limits: { size: 1024 * 1024 } });
	const errors: ParseError[] = [];
	const data = parse(file.value.toString(), errors, { allowTrailingComma: true });
	if (errors.length || !data || typeof data !== 'object' || Array.isArray(data)) { throw new Error('Invalid VS Code settings JSONC'); }
	const { entries, skipped } = planImport(data);
	if (!entries.length) { notifications.info('No supported settings found.'); return; }
	const confirmed = await dialogs.confirm({
		message: 'Import ' + entries.length + ' portable editor settings?',
		detail: entries.map(([key]) => key).join('\n') + '\n' + skipped + ' unsupported settings skipped.'
	});
	if (!confirmed.confirmed) { return; }
	await applyImport(entries, key => configuration.inspect(key).userLocalValue,
		(key, value) => configuration.updateValue(key, value, ConfigurationTarget.USER_LOCAL),
		key => log.error('[SideX-Preferences] Rollback failed for ' + key));
	log.info('[SideX-Preferences] Imported ' + entries.length + ' settings');
	notifications.info('Imported ' + entries.length + ' editor settings.');
});
