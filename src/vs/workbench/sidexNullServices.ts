/*---------------------------------------------------------------------------------------------
 *  SideX - A fast, native code editor
 *  Copyright (c) Siden Technologies, Inc. MIT Licensed.
 *--------------------------------------------------------------------------------------------*/

import { InstantiationType, registerSingleton } from '../platform/instantiation/common/extensions.js';
import { createDecorator } from '../platform/instantiation/common/instantiation.js';
import { Event } from '../base/common/event.js';
import { INotebookEditorService } from './contrib/notebook/browser/services/notebookEditorService.js';
import { INotebookService } from './contrib/notebook/common/notebookService.js';

// --- IAccessibleViewService ---
const IAccessibleViewService = createDecorator<IAccessibleViewService>('accessibleViewService');
interface IAccessibleViewService {
	readonly _serviceBrand: undefined;
	show(..._args: any[]): void;
}
class NullAccessibleViewService implements IAccessibleViewService {
	declare readonly _serviceBrand: undefined;
	show() {}
}
registerSingleton(IAccessibleViewService, NullAccessibleViewService, InstantiationType.Delayed);

// --- notebookEditorModelResolverService ---
const INotebookEditorModelResolverService = createDecorator<INotebookEditorModelResolverService>(
	'notebookEditorModelResolverService'
);
interface INotebookEditorModelResolverService {
	readonly _serviceBrand: undefined;
}
class NullNotebookEditorModelResolverService implements INotebookEditorModelResolverService {
	declare readonly _serviceBrand: undefined;
}
registerSingleton(
	INotebookEditorModelResolverService,
	NullNotebookEditorModelResolverService,
	InstantiationType.Delayed
);

// SideX does not bundle notebook editors, but shared workbench views still query them.
class NullNotebookService implements INotebookService {
	declare readonly _serviceBrand: undefined;
	readonly onAddViewType = Event.None;
	readonly onWillRemoveViewType = Event.None;
	readonly onDidChangeOutputRenderers = Event.None;

	async canResolve(): Promise<boolean> {
		return false;
	}

	getContributedNotebookTypes(): readonly [] {
		return [];
	}

	async withNotebookDataProvider(): Promise<never> {
		throw new Error('SideX does not provide notebook serializers.');
	}

	getNotebookTextModel(): undefined {
		return undefined;
	}

	getMimeTypeInfo(): readonly [] {
		return [];
	}
}
registerSingleton(INotebookService, NullNotebookService, InstantiationType.Delayed);

class NullNotebookEditorService implements INotebookEditorService {
	declare readonly _serviceBrand: undefined;
	readonly onDidAddNotebookEditor = Event.None;
	readonly onDidRemoveNotebookEditor = Event.None;

	retrieveWidget(): undefined {
		return undefined;
	}

	retrieveExistingWidgetFromURI(): undefined {
		return undefined;
	}

	retrieveAllExistingWidgets(): [] {
		return [];
	}

	listNotebookEditors(): readonly [] {
		return [];
	}
}
registerSingleton(INotebookEditorService, NullNotebookEditorService, InstantiationType.Delayed);

// --- INotebookKernelService ---
const INotebookKernelService = createDecorator<INotebookKernelService>('notebookKernelService');
interface INotebookKernelService {
	readonly _serviceBrand: undefined;
}
class NullNotebookKernelService implements INotebookKernelService {
	declare readonly _serviceBrand: undefined;
}
registerSingleton(INotebookKernelService, NullNotebookKernelService, InstantiationType.Delayed);

// --- INotebookExecutionStateService ---
const INotebookExecutionStateService = createDecorator<INotebookExecutionStateService>(
	'INotebookExecutionStateService'
);
interface INotebookExecutionStateService {
	readonly _serviceBrand: undefined;
}
class NullNotebookExecutionStateService implements INotebookExecutionStateService {
	declare readonly _serviceBrand: undefined;
}
registerSingleton(INotebookExecutionStateService, NullNotebookExecutionStateService, InstantiationType.Delayed);

// --- INotebookRendererMessagingService ---
const INotebookRendererMessagingService = createDecorator<INotebookRendererMessagingService>(
	'INotebookRendererMessagingService'
);
interface INotebookRendererMessagingService {
	readonly _serviceBrand: undefined;
}
class NullNotebookRendererMessagingService implements INotebookRendererMessagingService {
	declare readonly _serviceBrand: undefined;
}
registerSingleton(INotebookRendererMessagingService, NullNotebookRendererMessagingService, InstantiationType.Delayed);

// --- INotebookCellStatusBarService ---
const INotebookCellStatusBarService = createDecorator<INotebookCellStatusBarService>('notebookCellStatusBarService');
interface INotebookCellStatusBarService {
	readonly _serviceBrand: undefined;
}
class NullNotebookCellStatusBarService implements INotebookCellStatusBarService {
	declare readonly _serviceBrand: undefined;
}
registerSingleton(INotebookCellStatusBarService, NullNotebookCellStatusBarService, InstantiationType.Delayed);

// --- IWorkbenchIssueService ---
// Without this registration, any code path that injects the issue reporter
// (e.g. PromptExtensionInstallFailureAction after a failed extension install)
// crashes with "UNKNOWN service workbenchIssueService". SideX has no issue
// reporter window; reporting is a no-op.
import { IWorkbenchIssueService } from './contrib/issue/common/issue.js';

class NullWorkbenchIssueService implements IWorkbenchIssueService {
	declare readonly _serviceBrand: undefined;
	async openReporter(): Promise<void> {
		// no-op: SideX does not bundle the issue reporter
	}
}
registerSingleton(IWorkbenchIssueService, NullWorkbenchIssueService, InstantiationType.Delayed);
