import { Disposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import type { EditorInput } from '../../../common/editor/editorInput.js';
import { GroupsOrder, type IEditorGroup, type IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import type { IEditorService } from '../../../services/editor/common/editorService.js';

interface CloseTabsRequest {
	windowId: string;
	kind: 'groups' | 'tabs';
	ids: number[];
	preserveFocus?: boolean;
}

// Use the input's type id rather than importing every editor contribution into
// the desktop bootstrap. Some optional editors aren't in the SideX build.
function tabInput(editor: EditorInput & { original?: EditorInput & { viewType?: string }; modified?: EditorInput; viewType?: string }) {
	const original = editor.original?.resource?.toString();
	const modified = editor.modified?.resource?.toString();
	if (original && modified) {
		const notebookType = editor.original?.typeId === 'workbench.input.notebook' ? editor.original.viewType : undefined;
		return { kind: notebookType ? 'notebookDiff' : 'textDiff', original, modified, notebookType };
	}
	const uri = editor.resource?.toString();
	switch (editor.typeId) {
		case 'workbench.editors.terminal': return { kind: 'terminal' };
		case 'workbench.editors.webviewInput': return { kind: 'webview', viewType: editor.viewType };
		case 'workbench.editors.customEditor': return { kind: 'custom', uri, viewType: editor.viewType };
		case 'workbench.input.notebook': return { kind: 'notebook', uri, notebookType: editor.viewType };
		default: return uri ? { kind: 'text', uri } : undefined;
	}
}

/** Synchronizes editor groups, including inactive tabs with no live text model. */
export class ExtensionEditorTabs extends Disposable {
	// A shared extension worker broadcasts requests to all SideX windows.
	readonly windowId = generateUuid();
	private ids = new WeakMap<IEditorGroup, WeakMap<EditorInput, number>>();
	private nextId = 0;
	private queued = false;
	private lastSnapshot = '';

	constructor(
		private readonly groups: IEditorGroupsService,
		editors: IEditorService,
		private readonly send: (params: Record<string, unknown>) => void,
	) {
		super();
		// A single operation (e.g. dragging a tab) can change several groups.
		const schedule = () => {
			if (this.queued) { return; }
			this.queued = true;
			queueMicrotask(() => { this.queued = false; this.sync(); });
		};
		this._register(editors.onDidEditorsChange(schedule));
		this._register(groups.onDidChangeActiveGroup(schedule));
		this._register(groups.onDidAddGroup(schedule));
		this._register(groups.onDidRemoveGroup(schedule));
		this._register(groups.onDidMoveGroup(schedule));
		this._register(groups.onDidChangeGroupIndex(schedule));
		void groups.whenReady.then(schedule);
	}

	sync(force = false): void {
		if (this._store.isDisposed || !this.groups.groups.length) { return; }
		// A cached EditorInput can be reopened. Keep ids only for tabs that
		// remained open since the previous snapshot.
		const nextIds = new WeakMap<IEditorGroup, WeakMap<EditorInput, number>>();
		const groups = this.groups.getGroups(GroupsOrder.GRID_APPEARANCE).map((group, index) => {
			const previous = this.ids.get(group);
			const ids = new WeakMap<EditorInput, number>();
			nextIds.set(group, ids);
			return {
				id: group.id, viewColumn: index + 1, isActive: group === this.groups.activeGroup,
				tabs: group.editors.map((editor, i) => {
					const id = previous?.get(editor) ?? ++this.nextId;
					ids.set(editor, id);
					return {
						id, label: editor.getName(), input: tabInput(editor),
						isActive: group.activeEditor === editor, isDirty: editor.isDirty(),
						isPinned: group.isSticky(i), isPreview: !group.isPinned(i),
					};
				}),
			};
		});
		if (!groups.some(group => group.isActive)) { return; }
		this.ids = nextIds;
		const snapshot = JSON.stringify(groups);
		if (force || snapshot !== this.lastSnapshot) {
			this.lastSnapshot = snapshot;
			this.send({ windowId: this.windowId, groups });
		}
	}

	async close({ windowId, kind, ids, preserveFocus }: CloseTabsRequest): Promise<boolean> {
		if (windowId !== this.windowId || !Array.isArray(ids) || !ids.length) { return false; }
		const requested = new Set(ids);
		const targets = new Map<IEditorGroup, EditorInput[]>();
		for (const group of this.groups.groups) {
			if (kind === 'groups' && requested.delete(group.id)) {
				targets.set(group, [...group.editors]);
			} else if (kind === 'tabs') {
				const inputs = group.editors.filter(editor => {
					const id = this.ids.get(group)?.get(editor);
					return id !== undefined && requested.delete(id);
				});
				if (inputs.length) { targets.set(group, inputs); }
			}
		}
		if (requested.size) { return false; }
		try {
			for (const [group, inputs] of targets) {
				// Another operation can run while a dirty editor confirmation is open.
				if (group !== this.groups.getGroup(group.id) || inputs.some(editor => !group.editors.includes(editor))) { return false; }
				if (inputs.length && !await group.closeEditors(inputs, { preserveFocus })) { return false; }
				if (kind === 'groups' && this.groups.getGroup(group.id) === group) {
					if (group.count) { return false; }
					if (this.groups.groups.length > 1) { this.groups.removeGroup(group); }
				}
			}
			return true;
		} finally {
			// Flush the new model before resolving the extension's close promise.
			this.sync();
		}
	}
}
