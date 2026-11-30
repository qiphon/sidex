import { localize2 } from '../../../nls.js';
import { URI } from '../../../base/common/uri.js';
import { isWindows } from '../../../base/common/platform.js';
import { Action2, MenuId, registerAction2 } from '../../../platform/actions/common/actions.js';
import { CommandsRegistry } from '../../../platform/commands/common/commands.js';
import { ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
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
