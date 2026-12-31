import type { ILocalExtension } from '../../../../platform/extensionManagement/common/extensionManagement.js';
import { groupByExtension } from '../../../../platform/extensionManagement/common/extensionManagementUtil.js';
import { ExtensionType } from '../../../../platform/extensions/common/extensions.js';
import type { IWorkbenchExtensionEnablementService, IWorkbenchExtensionManagementService } from '../../../services/extensionManagement/common/extensionManagement.js';

export interface IProfileExtension {
	id: string;
	version: string;
	/** System extensions resolve only against the application's packaged resources. */
	path: string | null;
}

/** The panel and the desktop host must resolve overrides before filtering disabled entries. */
export function selectInstalledExtensions(all: ILocalExtension[]): ILocalExtension[] {
	return groupByExtension(all, extension => extension.identifier).map(group => {
		const priority = (extension: ILocalExtension) => extension.isWorkspaceScoped ? 2 : extension.type === ExtensionType.User ? 1 : 0;
		return group.reduce((selected, candidate) => priority(candidate) >= priority(selected) ? candidate : selected);
	});
}

export async function readEnabledExtensions(
	management: IWorkbenchExtensionManagementService,
	enablement: IWorkbenchExtensionEnablementService,
): Promise<IProfileExtension[]> {
	const installed = selectInstalledExtensions(await management.getInstalled());
	const states = enablement.getEnablementStates(installed);
	const catalog: IProfileExtension[] = [];
	for (const [index, extension] of installed.entries()) {
		if (!extension.isValid || !enablement.isEnabledEnablementState(states[index])) {
			continue;
		}
		const system = extension.type === ExtensionType.System;
		if (!system && (extension.location.scheme !== 'file' || !extension.location.fsPath)) {
			continue;
		}
		catalog.push({
			id: extension.identifier.id.toLowerCase(),
			version: extension.manifest.version,
			path: system ? null : extension.location.fsPath,
		});
	}
	return catalog.sort((a, b) => a.id.localeCompare(b.id));
}
