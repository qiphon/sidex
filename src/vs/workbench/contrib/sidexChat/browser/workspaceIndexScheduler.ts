/*---------------------------------------------------------------------------------------------
 *  Schedule local workspace scans without competing with editor restoration.
 *--------------------------------------------------------------------------------------------*/

import { IntervalTimer, Sequencer, TimeoutTimer } from '../../../../base/common/async.js';
import { Disposable, IDisposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { IndexRefreshController } from './indexRefreshController.js';

interface IndexTasks {
	readonly whenReady: Promise<unknown>;
	idle(callback: () => Promise<void>): IDisposable;
	readAutoIndex(): Promise<unknown>;
	context(root: string): Promise<void>;
	watch(root: string): void;
	build(root: string): Promise<unknown>;
	refresh(root: string): Promise<unknown>;
}

interface Workspace {
	readonly root: string;
	context?: Promise<boolean>;
	built?: boolean;
}

export class WorkspaceIndexScheduler extends Disposable {
	private readonly pending = this._register(new MutableDisposable<IDisposable>());
	private readonly periodic = this._register(new IntervalTimer());
	private readonly afterEdit = this._register(new TimeoutTimer());
	private readonly scans = new Sequencer();
	private readonly search: IndexRefreshController;
	private active: Workspace | undefined;
	private builtRoot: string | undefined;

	constructor(private readonly tasks: IndexTasks) {
		super();
		this.search = this._register(new IndexRefreshController(tasks));
	}

	activate(root: string | null, settingChanged = false): void {
		if (this._store.isDisposed || (!settingChanged && root === this.active?.root)) { return; }
		this.pending.clear();
		this.periodic.cancel();
		this.afterEdit.cancel();
		this.active = undefined;
		if (!root || root === '.' || root === '/') { return; }

		// Native scans already submitted cannot be cancelled. Keep their results
		// scoped to this activation, even if a folder is closed and reopened.
		const workspace: Workspace = this.active = { root };
		void this.tasks.whenReady.then(() => this.defer(workspace, async () => {
			const ready = await this.ensureContext();
			this.defer(workspace, async () => {
				if (ready) { this.tasks.watch(root); }
				await this.scans.queue(async () => {
					if (this.active !== workspace) { return; }
					if (this.builtRoot === root) {
						await this.search.refresh();
					} else {
						this.builtRoot = undefined;
						await this.search.activate(root);
						this.builtRoot = root;
					}
				});
				if (this.active === workspace) {
					workspace.built = true;
					this.periodic.cancelAndSet(() => void this.refresh(), 5 * 60_000);
				}
			});
		}));
	}

	private async enabled(workspace: Workspace): Promise<boolean> {
		const setting = await this.tasks.readAutoIndex().catch(() => false);
		return this.active === workspace && setting !== false && setting !== 'false';
	}

	private defer(workspace: Workspace, task: () => Promise<void>): void {
		if (this.active !== workspace) { return; }
		this.pending.value = this.tasks.idle(() => {
			return this.enabled(workspace).then(async enabled => { if (enabled) { await task(); } }).catch(() => {
				console.warn('[sidex-index] background indexing unavailable');
			});
		});
	}

	/** Explicit @codebase requests join an in-flight scan or start one on demand. */
	ensureContext(): Promise<boolean> {
		const workspace = this.active;
		if (!workspace) { return Promise.resolve(false); }
		return workspace.context ??= this.scans.queue(async () => {
			if (this.active !== workspace) { return false; }
			try {
				await this.tasks.context(workspace.root);
				return this.active === workspace;
			} catch {
				workspace.context = undefined;
				return false;
			}
		});
	}

	scheduleRefresh(): void {
		if (this.active?.built) {
			this.afterEdit.cancelAndSet(() => void this.refresh(), 15_000);
		}
	}

	async refresh(): Promise<void> {
		const workspace = this.active;
		if (!workspace?.built || !await this.enabled(workspace)) { return; }
		await this.search.refresh().catch(() => { /* retry on the next edit or interval */ });
	}

	override dispose(): void {
		this.active = undefined;
		super.dispose();
	}
}
