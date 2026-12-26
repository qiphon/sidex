/*---------------------------------------------------------------------------------------------
 *  SideX extension comment controllers and thread notifications.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';

export interface ICommentController {
	id: string;
	label: string;
	features: {};
}

export const ICommentService = createDecorator<ICommentService>('commentService');
export interface ICommentService {
	readonly _serviceBrand: undefined;
	readonly onDidSetResourceCommentInfos: Event<unknown>;
	readonly onDidSetAllCommentThreads: Event<unknown>;
	readonly onDidUpdateCommentThreads: Event<unknown>;
	readonly onDidChangeActiveEditingCommentThread: Event<unknown>;
	readonly onDidSetDataProvider: Event<void>;
	readonly onDidDeleteDataProvider: Event<string | undefined>;
	readonly onDidChangeCommentingEnabled: Event<boolean>;
	registerCommentController(id: string, controller: ICommentController): void;
	unregisterCommentController(id?: string): void;
	updateComments(ownerId: string, event: any): void;
	updateNotebookComments(ownerId: string, event: any): void;
	updateCommentingRanges(...args: any[]): void;
	setWorkspaceComments(...args: any[]): void;
	onResourceHasCommentingRanges(...args: any[]): any;
}

class CommentService extends Disposable implements ICommentService {
	declare readonly _serviceBrand: undefined;
	private readonly controllers = new Map<string, ICommentController>();
	private readonly added = this._register(new Emitter<void>());
	private readonly removed = this._register(new Emitter<string | undefined>());
	private readonly changed = this._register(new Emitter<unknown>());
	private readonly threads = this._register(new Emitter<unknown>());
	private readonly ranges = this._register(new Emitter<unknown>());
	readonly onDidSetDataProvider = this.added.event;
	readonly onDidDeleteDataProvider = this.removed.event;
	readonly onDidUpdateCommentThreads = this.changed.event;
	readonly onDidSetAllCommentThreads = this.threads.event;
	readonly onDidSetResourceCommentInfos = this.ranges.event;
	readonly onResourceHasCommentingRanges = this.ranges.event;
	readonly onDidChangeActiveEditingCommentThread = Event.None;
	readonly onDidChangeCommentingEnabled = Event.None;

	registerCommentController(id: string, controller: ICommentController): void {
		this.controllers.set(id, controller);
		this.added.fire();
	}

	unregisterCommentController(id?: string): void {
		if (id === undefined) {
			this.controllers.clear();
		} else {
			this.controllers.delete(id);
		}
		this.removed.fire(id);
	}

	updateComments(ownerId: string, event: unknown): void {
		this.changed.fire({ ownerId, event });
	}

	updateNotebookComments(ownerId: string, event: unknown): void {
		this.changed.fire({ ownerId, event, notebook: true });
	}

	updateCommentingRanges(ownerId: string, ranges: unknown): void {
		this.ranges.fire({ ownerId, ranges });
	}

	setWorkspaceComments(ownerId: string, comments: unknown): void {
		this.threads.fire({ ownerId, comments });
	}
}
registerSingleton(ICommentService, CommentService, InstantiationType.Delayed);
