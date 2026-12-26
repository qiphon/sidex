import { Disposable } from '../../../../base/common/lifecycle.js';
import { ITreeItem, ITreeView, IRevealOptions } from '../../../common/views.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';

export class TauriTreeView extends Disposable {
	private readonly items = new Map<string, ITreeItem>();
	private readonly children = new Map<string | undefined, string[]>();

	constructor(
		private readonly viewId: string,
		readonly tree: ITreeView,
		private readonly views: IViewsService,
		getChildren: (handle?: string) => Promise<ITreeItem[]>,
		notify: (event: string, value: unknown) => void,
	) {
		super();
		this._register(tree.onDidExpandItem(item => notify('expand', item.handle)));
		this._register(tree.onDidCollapseItem(item => notify('collapse', item.handle)));
		this._register(tree.onDidChangeVisibility(visible => notify('visibility', visible)));
		this._register(tree.onDidChangeSelectionAndFocus(({ selection }) => notify('selection', selection.map(item => item.handle))));
		this._register(tree.onDidChangeCheckboxState(items => notify('checkbox', items.map(item => [item.handle, item.checkbox?.isChecked ? 1 : 0]))));
		tree.dataProvider = {
			getChildren: async parent => {
				const items = await getChildren(parent?.handle);
				this.forget(parent?.handle);
				for (const item of items) {
					this.items.set(item.handle, item);
				}
				this.children.set(parent?.handle, items.map(item => item.handle));
				return items;
			},
		};
		notify('visibility', tree.visible);
	}

	private forget(parent?: string): void {
		for (const handle of this.children.get(parent) ?? []) {
			this.forget(handle);
			this.items.delete(handle);
		}
		this.children.delete(parent);
	}

	async open(focus: boolean): Promise<void> {
		await this.views.openView(this.viewId, focus);
		if (!this.children.has(undefined)) {
			await this.tree.refresh();
		}
	}

	async reveal(handle: string, options: IRevealOptions): Promise<void> {
		const item = this.items.get(handle);
		if (!item) { throw new Error('Unknown tree item in ' + this.viewId); }
		await this.tree.reveal(item);
		if (options.select !== false) { this.tree.setSelection([item]); }
		if (options.focus) { this.tree.setFocus(item); }
		let level = [item];
		for (let depth = Math.min(3, Number(options.expand) || 0); depth > 0 && level.length; depth--) {
			await this.tree.expand(level);
			level = level.flatMap(node => (this.children.get(node.handle) ?? []).map(id => this.items.get(id)!));
		}
	}

	refresh(handle?: string): Promise<void> {
		const item = handle && this.items.get(handle);
		return this.tree.refresh(item ? [item] : undefined);
	}

	override dispose(): void {
		this.tree.dataProvider = undefined;
		this.items.clear();
		this.children.clear();
		super.dispose();
	}
}
