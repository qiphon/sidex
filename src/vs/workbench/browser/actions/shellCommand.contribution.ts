import { type CliLaunch, trackCliEditor } from '../../../../desktop-session.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { getCodeEditor } from '../../../editor/browser/editorBrowser.js';
import { EditorOption } from '../../../editor/common/config/editorOptions.js';
import { IFileService } from '../../../platform/files/common/files.js';
import { IInstantiationService, ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { type IEditorPane } from '../../common/editor.js';
import { GitMergeController } from '../../contrib/scm/browser/gitMergeController.js';
import { scanConflicts } from '../../contrib/scm/browser/gitMergeConflicts.js';
import { IEditorService } from '../../services/editor/common/editorService.js';
import { IFilesConfigurationService } from '../../services/filesConfiguration/common/filesConfigurationService.js';
import { ITextFileService } from '../../services/textfile/common/textfiles.js';
import { localize2 } from '../../../nls.js';
import { URI } from '../../../base/common/uri.js';
import { isWindows } from '../../../base/common/platform.js';
import { Action2, MenuId, registerAction2 } from '../../../platform/actions/common/actions.js';
import { CommandsRegistry } from '../../../platform/commands/common/commands.js';
import { INotificationService } from '../../../platform/notification/common/notification.js';
import { IWorkspaceContextService, WorkbenchState } from '../../../platform/workspace/common/workspace.js';
import { IUriIdentityService } from '../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkspaceEditingService } from '../../services/workspaces/common/workspaceEditing.js';

// Register in the desktop workbench independently of optional chat contributions.
if (!isWindows) {
	registerAction2(class extends Action2 {
		constructor() {
			super({ id: 'sidex.shell.install', title: localize2('sidex.shell.installPath', "Shell Command: Install 'sidex' command in PATH"), f1: true, menu: { id: MenuId.GlobalActivity, group: '2_configuration', order: 7 } });
		}
		async run(accessor: ServicesAccessor): Promise<void> {
			const notifications = accessor.get(INotificationService);
			try {
				const { invoke } = await import('@tauri-apps/api/core');
				const path = await invoke<string>('install_shell_command');
				notifications.info(path.endsWith('/.local/bin/sidex') ? `Installed ${path}. If needed, add export PATH="$HOME/.local/bin:$PATH" to your shell profile and reopen the terminal.` : `Installed ${path}. Open a terminal and run sidex .`);
			} catch (error) { notifications.error(`SideX shell command installation failed: ${String(error)}`); }
		}
	});
	registerAction2(class extends Action2 {
		constructor() {
			super({ id: 'sidex.shell.uninstall', title: localize2('sidex.shell.uninstallPath', "Shell Command: Uninstall 'sidex' command from PATH"), f1: true });
		}
		async run(accessor: ServicesAccessor): Promise<void> {
			const notifications = accessor.get(INotificationService);
			try {
				const { invoke } = await import('@tauri-apps/api/core');
				const removed = await invoke<boolean>('uninstall_shell_command');
				notifications.info(removed ? 'SideX shell command removed.' : 'SideX shell command was not installed.');
			} catch (error) { notifications.error(String(error)); }
		}
	});
}

CommandsRegistry.registerCommand('sidex.cli.addFolder', async (accessor, path: string) => {
	const context = accessor.get(IWorkspaceContextService);
	const uri = URI.file(path);
	const extUri = accessor.get(IUriIdentityService).extUri;
	if (context.getWorkspace().folders.some(folder => extUri.isEqual(folder.uri, uri))) { return true; }
	const alreadyMultiRoot = context.getWorkbenchState() === WorkbenchState.WORKSPACE;
	await accessor.get(IWorkspaceEditingService).addFolders([{ uri }], true);
	return alreadyMultiRoot;
});

CommandsRegistry.registerCommand('sidex.cli.showError', (accessor, error: string) => {
	accessor.get(INotificationService).error(error);
});

CommandsRegistry.registerCommand('sidex.cli.openEditor', async (accessor, request: CliLaunch) => {
	const editors = accessor.get(IEditorService);
	const files = accessor.get(IFileService);
	const config = accessor.get(IFilesConfigurationService);
	const instantiation = accessor.get(IInstantiationService);
	const textFiles = accessor.get(ITextFileService);
	const paths = request.paths ?? [request.path];
	const resource = URI.file(request.mode === 'merge' ? paths[3] : request.path);
	const state = new DisposableStore();
	let resultSaved = true;
	try {
		let pane: IEditorPane | undefined;
		if (request.mode === 'diff') {
			pane = await editors.openEditor({
				original: { resource: URI.file(paths[0]) }, modified: { resource: URI.file(paths[1]) }, options: { pinned: true }
			});
		} else if (request.mode === 'merge') {
			const draft = request.mergeDraft;
			if (typeof draft !== 'string') { throw new Error('Missing merge draft'); }
			const exists = await files.exists(resource);
			const output = exists ? resource : resource.with({ scheme: 'untitled' });
			if (textFiles.isDirty(output)) { throw new Error('Save or close the unsaved merge result before merging.'); }
			state.add(config.disableAutoSave(output));
			pane = await editors.openEditor({ resource, forceUntitled: !exists, options: { pinned: true } });
			const editor = getCodeEditor(pane?.getControl());
			const model = editor?.getModel();
			if (!editor || !model || model.uri.toString() !== output.toString() || editor.getOption(EditorOption.readOnly)) {
				throw new Error('Cannot open the merge result as editable text.');
			}
			if (exists && textFiles.isDirty(output)) { throw new Error('The merge result has unsaved changes.'); }
			resultSaved = exists && model.getValue() === draft;
			state.add(textFiles.files.onDidSave(({ model: saved }) => {
				if (saved.resource.toString() === resource.toString()) { resultSaved = true; }
			}));
			if (model.getValue() !== draft) {
				editor.pushUndoStop();
				if (!editor.executeEdits('sidex.cli.merge', [{ range: model.getFullModelRange(), text: draft }])) {
					throw new Error('Cannot apply the merge draft.');
				}
				editor.pushUndoStop();
			}
			if (scanConflicts(model.getLinesContent()).hasMarkers) {
				state.add(instantiation.createInstance(GitMergeController, output));
			}
		} else {
			const selection = request.line ? { startLineNumber: request.line, startColumn: request.column ?? 1 } : undefined;
			pane = await editors.openEditor({ resource, options: { pinned: true, selection } });
		}
		if (!pane?.input) { throw new Error('Could not open the requested editor.'); }
		trackCliEditor(editors, pane.input, async () => {
			state.dispose();
			if (!request.waitId) { return; }
			let success = true;
			if (request.mode === 'merge') {
				try {
					const result = await textFiles.read(resource);
					success = resultSaved && !scanConflicts(result.value.split(/\r?\n/)).hasMarkers;
				} catch { success = false; }
			}
			const { invoke } = await import('@tauri-apps/api/core');
			await invoke('finish_cli_wait', { waitId: request.waitId, success });
		});
	} catch (error) {
		state.dispose();
		throw error;
	}
});
