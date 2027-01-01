import { VSBuffer } from '../../../../base/common/buffer.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { FileOperationResult, IFileService, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IUserDataProfilesService } from '../../../../platform/userDataProfile/common/userDataProfile.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IUserDataProfileManagementService, IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { mergePortableSettings, portableKeys, PortableSettings, readPortable } from './portableSettings.js';

registerAction2(class extends Action2 {
	constructor() {
		super({ id: 'workbench.profiles.actions.createProfile', title: localize2('sidex.createProfile', 'Profiles: Create Profile...'), f1: true });
	}
	async run(accessor: ServicesAccessor) {
		const profiles = accessor.get(IUserDataProfilesService);
		const service = accessor.get(IUserDataProfileManagementService);
		const name = await accessor.get(IQuickInputService).input({
			prompt: '新配置档案的名称',
			validateInput: async value => !value.trim() || profiles.profiles.some(p => p.name.toLowerCase() === value.trim().toLowerCase())
				? '请输入未被使用的名称' : undefined
		});
		if (name?.trim()) { await service.createAndEnterProfile(name.trim()); }
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({ id: 'workbench.profiles.actions.switchProfile', title: localize2('sidex.switchProfile', 'Profiles: Switch Profile...'), f1: true });
	}
	async run(accessor: ServicesAccessor) {
		const service = accessor.get(IUserDataProfileManagementService);
		const active = accessor.get(IUserDataProfileService).currentProfile;
		const choices = accessor.get(IUserDataProfilesService).profiles.map(profile => ({
			label: profile.name, description: profile.id === active.id ? '当前使用' : undefined, profile
		}));
		const pick = await accessor.get(IQuickInputService).pick(choices, { placeHolder: '切换配置档案' });
		if (pick) { await service.switchProfile(pick.profile); }
	}
});

const pathKey = 'sidex.sync.settingsFile';
const baseKey = 'sidex.sync.settingsBase';
const encode = (settings: PortableSettings) => JSON.stringify({ version: 1, settings }, null, 2) + '\n';

class SharedSettings extends Disposable {
	static readonly ID = 'sidex.portableSettings';
	private busy = false;
	private warned = false;
	constructor(
		@IConfigurationService private readonly config: IConfigurationService,
		@IStorageService private readonly store: IStorageService,
		@IFileService private readonly files: IFileService,
		@IFileDialogService private readonly dialogs: IFileDialogService,
		@IQuickInputService private readonly input: IQuickInputService,
		@INotificationService private readonly notices: INotificationService,
		@IUserDataProfileService private readonly profiles: IUserDataProfileService
	) {
		super();
		const sync = this;
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: 'workbench.userDataSync.actions.syncNow', title: localize2('sidex.settingsSync', 'Settings Sync: Sync Now...'), f1: true });
			}
			run() { return sync.run(true); }
		}));
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: 'workbench.userDataSync.actions.turnOff', title: localize2('sidex.stopSync', 'Settings Sync: Turn Off'), f1: true });
			}
			run() {
				sync.store.remove(pathKey, StorageScope.PROFILE);
				sync.store.remove(baseKey, StorageScope.PROFILE);
				sync.notices.info('已关闭当前档案的设置同步，保留共享文件');
			}
		}));
		const timer = setInterval(() => void this.run(false), 60000);
		this._register(toDisposable(() => clearInterval(timer)));
		void this.run(false);
	}

	private snapshot() {
		const settings: PortableSettings = {};
		for (const key of portableKeys) {
			const v = this.config.inspect(key).userLocalValue;
			if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') { settings[key] = v; }
		}
		return settings;
	}

	private async run(manual: boolean) {
		if (this.busy) { return; }
		this.busy = true;
		try {
			const profile = this.profiles.currentProfile.id;
			let path = this.store.get(pathKey, StorageScope.PROFILE);
			if (!path && manual) {
				const picked = await this.dialogs.showOpenDialog({
					title: '选择受信任的共享目录，每分钟合并编辑器、主题和字号偏好',
					canSelectFolders: true, canSelectFiles: false, canSelectMany: false, availableFileSystems: ['file']
				});
				if (!picked?.length || profile !== this.profiles.currentProfile.id) { return; }
				path = URI.joinPath(picked[0], 'sidex-settings.json').toString();
				this.store.store(pathKey, path, StorageScope.PROFILE, StorageTarget.MACHINE);
			}
			if (!path) { return; }
			const active = () => this.profiles.currentProfile.id === profile && this.store.get(pathKey, StorageScope.PROFILE) === path;
			const resource = URI.parse(path);
			const previous = this.store.get(baseKey, StorageScope.PROFILE);
			const base = previous ? readPortable(previous) : {};
			const read = () => this.files.readFile(resource, { limits: { size: 65536 } }).catch(error => {
				if (toFileOperationResult(error) === FileOperationResult.FILE_NOT_FOUND) { return undefined; }
				throw error;
			});
			const original = await read();
			if (!active()) { return; }
			const remote = original ? readPortable(original.value.toString()) : base;
			const local = this.snapshot();
			const { merged, conflicts } = mergePortableSettings(base, local, remote);
			if (!manual && conflicts.length) {
				if (!this.warned) {
					this.notices.prompt(Severity.Warning, '共享目录与本机设置存在冲突，已暂停同步', [{ label: '选择保留的值', run: () => this.run(true) }]);
					this.warned = true;
				}
				return;
			}
			for (const key of conflicts) {
				const pick = await this.input.pick([local, remote].map((source, i) => ({
					label: i ? '使用共享版本' : '保留本机版本', description: JSON.stringify(source[key]) ?? '恢复默认值', source
				})), { placeHolder: key, ignoreFocusLost: true });
				if (!pick || !active()) { return; }
				if (pick.source[key] !== undefined) { merged[key] = pick.source[key]; }
			}
			const text = encode(merged);
			readPortable(text);
			if (!original && previous && !manual) { throw new Error('共享文件暂不可用，请检查同步目录'); }
			if ((await read())?.value.toString() !== original?.value.toString() || !active() || encode(this.snapshot()) !== encode(local)) {
				throw new Error('设置发生变化，请重新同步');
			}
			if (!original) {
				await this.files.createFile(resource, VSBuffer.fromString(text));
			} else if (portableKeys.some(k => merged[k] !== remote[k])) {
				await this.files.writeFile(resource, VSBuffer.fromString(text), { mtime: original.mtime, etag: original.etag });
			}
			for (const key of portableKeys) {
				if (!active()) { return; }
				if (merged[key] !== local[key]) {
					if (this.config.inspect(key).userLocalValue !== local[key]) { throw new Error('本机设置已更改，请重新同步'); }
					await this.config.updateValue(key, merged[key], ConfigurationTarget.USER_LOCAL);
				}
			}
			if (!active()) { return; }
			this.store.store(baseKey, text, StorageScope.PROFILE, StorageTarget.MACHINE);
			this.warned = false;
			if (manual) { this.notices.info('已同步编辑偏好，每分钟检查 ' + resource.fsPath); }
		} catch (e) {
			if (manual || !this.warned) { this.notices.warn('设置同步暂停。' + String(e)); }
			this.warned = true;
		} finally {
			this.busy = false;
		}
	}
}
registerWorkbenchContribution2(SharedSettings.ID, SharedSettings, WorkbenchPhase.AfterRestored);
