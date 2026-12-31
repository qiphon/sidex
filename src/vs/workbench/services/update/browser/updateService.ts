/*---------------------------------------------------------------------------------------------
 *  SideX — Tauri-backed update service.
 *
 *  Mirrors VS Code's `IUpdateService` state machine (see
 *  `platform/update/common/update.ts`). All heavy lifting lives in the
 *  native `sidex-update` crate; this class is a thin bridge that:
 *
 *    1. invokes Rust Tauri commands for each VS Code lifecycle method
 *    2. subscribes to the `sidex://update/state-change` Tauri event
 *       and re-dispatches it through the workbench `onStateChange` emitter
 *--------------------------------------------------------------------------------------------*/

export interface IUpdateProvider {
	checkForUpdate(): Promise<boolean>;
}

import { runtimeErrors } from '../../../../../runtime-errors.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IStorageService, WillSaveStateReason } from '../../../../platform/storage/common/storage.js';
import { IWorkingCopyService } from '../../workingCopy/common/workingCopyService.js';
import { IUpdateService, State, StateType, UpdateDownloadChannel, UpdateType } from '../../../../platform/update/common/update.js';

const STATE_EVENT = 'sidex://update/state-change';

interface TauriCore {
	invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
}

interface TauriEvent {
	listen(event: string, handler: (e: { payload: unknown }) => void): Promise<() => void>;
}

async function loadTauri(): Promise<{ core: TauriCore; event: TauriEvent } | undefined> {
	try {
		const [core, event] = await Promise.all([import('@tauri-apps/api/core'), import('@tauri-apps/api/event')]);
		return { core, event };
	} catch {
		return undefined;
	}
}

const pendingVersionKey = 'sidex.update.pendingVersion';

export class SidexUpdateService implements IUpdateService {
	declare readonly _serviceBrand: undefined;

	private readonly _onStateChange = new Emitter<State>();
	readonly onStateChange: Event<State> = this._onStateChange.event;

	private _state: State = State.Uninitialized;
	private _tauriReady: Promise<{ core: TauriCore; event: TauriEvent } | undefined>;

	constructor(
		@INotificationService private readonly notificationService: INotificationService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IWorkingCopyService private readonly workingCopies: IWorkingCopyService,
		@IStorageService private readonly storage: IStorageService,
	) {
		this._tauriReady = loadTauri();
		this._bootstrap();
	}

	get state(): State {
		return this._state;
	}

	private setState(next: State): void {
		this._state = next;
		this._onStateChange.fire(next);
	}

	private async _bootstrap(): Promise<void> {
		const tauri = await this._tauriReady;
		if (!tauri) {
			this.setState(State.Idle(UpdateType.Archive));
			return;
		}

		try {
			try {
				const expected = globalThis.localStorage?.getItem(pendingVersionKey);
				if (expected) {
					const actual = await (await import('@tauri-apps/api/app')).getVersion();
					globalThis.localStorage.removeItem(pendingVersionKey);
					this.showStatus(actual === expected ? `SideX 已升级到 ${actual}` : `SideX 当前版本为 ${actual}，预期版本为 ${expected}，请重新检查更新。`);
				}
			} catch (err) {
				console.warn('[sidex-update] version verification failed:', err);
			}
			await tauri.event.listen(STATE_EVENT, ({ payload }) => {
				if (isState(payload)) {
					this.showStatus(updateMessage(payload));
					this.setState(payload);
				}
			});
			await tauri.event.listen('sidex://update/prepare', ({ payload }) => this.prepareWindow(tauri.core, payload));
			const current = await tauri.core.invoke<unknown>('update_state');
			// A live event or explicit check can finish before the initial snapshot.
			if (this._state.type !== StateType.Uninitialized) { return; }
			if (isState(current)) {
				this.setState(current);
			} else {
				this.setState(State.Idle(UpdateType.Archive));
			}
		} catch (err) {
			runtimeErrors.record('update.bootstrap', err);
			this.setState(State.Idle(UpdateType.Archive));
		}
	}

	private preparation?: { id: string; dialog: HTMLDialogElement };

	// Freeze input between approving the restart and the native all-window decision.
	// A cancelled attempt must leave this workbench usable, including any dirty editors.
	private async prepareWindow(core: TauriCore, id: unknown): Promise<void> {
		if (id === this.preparation?.id) { return; }
		this.preparation?.dialog.remove();
		this.preparation = undefined;
		if (typeof id !== 'string') { return; }

		const dialog = globalThis.document.createElement('dialog');
		this.preparation = { id, dialog };
		let ready = false;
		try {
			if (!this.workingCopies.hasDirty) {
				dialog.textContent = '正在准备更新，等待所有 SideX 窗口安全退出…';
				dialog.addEventListener('cancel', event => event.preventDefault());
				globalThis.document.body.append(dialog);
				dialog.showModal();
				await this.storage.flush(WillSaveStateReason.SHUTDOWN);
				ready = !this.workingCopies.hasDirty;
			}
		} catch (err) {
			runtimeErrors.record('update.install', err);
		}
		if (this.preparation?.id !== id) { return; }
		if (!ready) { dialog.remove(); }
		try {
			await core.invoke('update_window_ready', { id, ready });
		} catch (err) {
			dialog.remove();
			runtimeErrors.record('update.install', err);
		}
	}

	async isLatestVersion(): Promise<boolean | undefined> {
		const state = this._state;
		if (state.type === 'idle' && state.notAvailable) {
			return true;
		}
		if (state.type === 'available for download' || state.type === 'ready') {
			return false;
		}
		return undefined;
	}

	private lastStatus = '';

	private showStatus(message: string): void {
		if (this.lastStatus === message) { return; }
		this.lastStatus = message;
		this.notificationService.status(message, { hideAfter: 7000 });
	}

	private get downloadChannel(): UpdateDownloadChannel {
		return this.configurationService.getValue('update.downloadChannel') === 'actions' ? 'actions' : 'release';
	}

	async checkForUpdates(explicit: boolean, channel = this.downloadChannel): Promise<void> {
		const operation = channel === 'actions' ? 'update.actions' : 'update.release';
		this.lastStatus = '';
		this.showStatus(channel === 'actions' ? '正在检查 SideX Actions 更新…' : '正在检查 SideX 更新…');
		const tauri = await this._tauriReady;
		if (!tauri) {
			this.showStatus('SideX 更新服务不可用，请在桌面版中检查更新。');
			return;
		}
		try {
			const result = await tauri.core.invoke<unknown>('update_check', { explicit, channel });
			if (!isState(result)) {
				runtimeErrors.record(operation, 'invalid response');
				this.showStatus('SideX 更新服务返回异常，请稍后重试。');
				return;
			}
			if (result.type === StateType.Idle && result.error) { runtimeErrors.record(operation, result.error); }
			this.showStatus(updateMessage(result));
			this.setState(result);
		} catch (err) {
			runtimeErrors.record(operation, err);
			this.showStatus(channel === 'actions' ? 'SideX Actions 更新检查失败，请查看日志。' : 'SideX 更新检查失败，请稍后重试。');
		}
	}

	async downloadUpdate(explicit: boolean): Promise<void> {
		// The native idle download shortcut checks Releases. Actions checks already stage the installer.
		if (explicit && this.downloadChannel === 'actions' && (this.state.type === StateType.Idle || this.state.type === StateType.Uninitialized)) {
			return this.checkForUpdates(true, 'actions');
		}
		const tauri = await this._tauriReady;
		if (!tauri) {
			return;
		}
		try {
			await tauri.core.invoke('update_download', { explicit });
		} catch (err) {
			runtimeErrors.record('update.download', err);
		}
	}

	async applyUpdate(): Promise<void> {
		const tauri = await this._tauriReady;
		if (!tauri) {
			return;
		}
		try {
			await tauri.core.invoke('update_apply');
		} catch (err) {
			runtimeErrors.record('update.apply', err);
		}
	}

	async quitAndInstall(): Promise<void> {
		const tauri = await this._tauriReady;
		if (!tauri) {
			return;
		}
		try {
			if (this._state.type === StateType.Ready) {
				try {
					globalThis.localStorage?.setItem(pendingVersionKey, this._state.update.version);
				} catch { /* Storage may be disabled. */ }
			}
			await tauri.core.invoke('update_quit_and_install');
		} catch (err) {
			try { globalThis.localStorage?.removeItem(pendingVersionKey); } catch { /* Storage may be disabled. */ }
			const message = `SideX 安装更新失败，应用仍在运行。${String(err)}`;
			if (this.state.type === StateType.Ready) {
				this.notificationService.prompt(Severity.Warning, message, [
					{ label: '重试安装', run: () => this.quitAndInstall() }
				], { sticky: true });
			} else {
				this.showStatus(message);
			}
			runtimeErrors.record('update.install', err);
		}
	}

	async _applySpecificUpdate(_packagePath: string): Promise<void> {
		// SideX doesn't expose side-loaded update packages; the VS Code flow
		// for this path isn't reachable in our UI.
	}

	async setInternalOrg(_internalOrg: string | undefined): Promise<void> {
		// Internal telemetry orgs are unused; keep the method for interface parity.
	}
}

function updateMessage(state: State): string {
	switch (state.type) {
		case StateType.Uninitialized: return 'SideX 更新服务尚未初始化。';
		case StateType.Disabled: return 'SideX 更新已禁用或未配置。';
		case StateType.CheckingForUpdates: return '正在检查 SideX 更新…';
		case StateType.Idle:
			if (state.error) { return 'SideX 更新检查失败，请稍后重试。'; }
			return state.notAvailable ? 'SideX 当前没有可用更新。' : 'SideX 更新服务空闲。';
		case StateType.AvailableForDownload: return '发现 SideX 新版本。';
		case StateType.Downloading:
			if (state.totalBytes && state.downloadedBytes !== undefined) {
				return `正在下载 SideX 更新 ${Math.floor(100 * state.downloadedBytes / state.totalBytes)}%`;
			}
			return '正在下载 SideX 更新…';
		case StateType.Downloaded: return 'SideX 更新已下载。';
		case StateType.Updating: return '正在安装 SideX 更新…';
		case StateType.Ready: return 'SideX 更新已就绪，重启后生效。';
		case StateType.Overwriting: return '正在替换待安装的 SideX 更新…';
		case StateType.Restarting: return '正在重启 SideX…';
		default: return 'SideX 更新状态异常。';
	}
}

function isState(value: unknown): value is State {
	if (!value || typeof value !== 'object') {
		return false;
	}
	const type = (value as { type?: unknown }).type;
	return typeof type === 'string';
}

registerSingleton(IUpdateService, SidexUpdateService, InstantiationType.Eager);
