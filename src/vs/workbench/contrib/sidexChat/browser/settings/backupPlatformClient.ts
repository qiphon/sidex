type BackupInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type Fields = Record<string, unknown>;
export function backupControls(status: Fields) {
	const linked = status.linked === true;
	const ready = linked && status.cloudAvailable === true && status.keyConfigured === true;
	return { login: !linked && status.authConfigured !== false, configure: linked, upload: ready, history: ready };
}
function pick(value: unknown, keys: readonly string[]): Fields {
	const result: Fields = {};
	if (value && typeof value === 'object') {
		const record = value as Fields;
		for (const key of keys) {
			const v = record[key];
			if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number' || v === null) {
				result[key] = v;
			}
		}
	}
	return result;
}
export class BackupPlatformClient {
	constructor(private readonly invoke: BackupInvoke) {}
	private provider?: string;
	private selected(cmd: string, args?: Fields) {
		return this.invoke(cmd, this.provider ? { ...args, provider: this.provider } : args);
	}
	async status(unlock = false) {
		// A native credential service may never reply. Only the winning response
		// can select a provider, including after a timeout and a successful retry.
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const response = await Promise.race([
				this.invoke('backup_status', unlock ? { unlock: true } : undefined),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error('读取备份状态超时，请检查系统凭据库后重试。')), unlock ? 60000 : 8000);
				})
			]);
			const result = pick(response, ['provider', 'linked', 'enabled', 'state', 'lastSuccessMs', 'accountLabel', 'appName', 'errorCode', 'cloudAvailable', 'schemaVersion', 'keyConfigured', 'authConfigured']);
			if (result.state === 'unavailable') {
				throw new Error('无法读取备份状态，请稍后重试。');
			}
			this.provider = typeof result.provider === 'string' ? result.provider : undefined;
			return result;
		} finally {
			clearTimeout(timer);
		}
	}
	async selectProvider(provider: string) {
		await this.invoke('backup_select_provider', { provider });
	}
	async connectWebdav(provider: string, endpoint: string, username: string, password: string) {
		await this.invoke('backup_connect_webdav', { provider, endpoint, username, password });
	}
	async importLogin(password: string) {
		return pick(await this.invoke('backup_import_login', { password }), ['linked', 'cancelled']);
	}
	async options() {
		const data = await this.invoke('backup_options') as Fields;
		if (!data || !Array.isArray(data.folders)) { throw new Error('无法读取备份范围'); }
		return {
			settings: data.settings === true, extensions: data.extensions === true,
			...(typeof data.retentionCount === 'number' ? { retentionCount: data.retentionCount } : {}),
			intervalMinutes: Number(data.intervalMinutes), ...(data.legacy === true ? { legacy: true } : {}),
			folders: data.folders.filter((item): item is string => typeof item === 'string')
		};
	}
	async setOptions(settings: boolean, extensions: boolean, intervalMinutes: number, retentionCount?: number) {
		await this.invoke('backup_set_options', { settings, extensions, intervalMinutes, ...(retentionCount === undefined ? {} : { retentionCount }) });
	}
	async addFolder() { return await this.invoke('backup_add_folder') === true; }
	async removeFolder(index: number) { await this.invoke('backup_remove_folder', { index }); }
	async coverage() {
		const result = await this.invoke('backup_coverage') as { schemaVersion?: unknown; categories?: unknown[]; excluded?: unknown };
		if (result.schemaVersion !== 2) { throw new Error('Unsupported backup schema'); }
		return {
			schemaVersion: 2,
			categories: Array.isArray(result.categories) ? result.categories.map(v => pick(v, ['id', 'count', 'bytes', 'excluded'])) : [],
			...(typeof result.excluded === 'number' ? { excluded: result.excluded } : {})
		};
	}
	async configureApp(appKey: string, secretKey: string, appName?: string) {
		await this.invoke('backup_configure_app', { appKey, secretKey, ...(appName ? { appName } : {}) });
	}
	async forgetApp() { await this.invoke('backup_forget_app'); }
	async beginDeviceAuth() { return pick(await this.invoke('backup_begin_auth', { device: true }), ['attemptId', 'userCode', 'retryAfterMs']); }
	async beginAuth(standard = false) { return pick(await this.invoke('backup_begin_auth', { standard }), ['attemptId']); }
	async openAuth(attemptId: string) { await this.invoke('backup_open_auth', { attemptId }); }
	async cancelAuth(attemptId: string) { await this.invoke('backup_cancel_auth', { attemptId }); }
	async pollAuth(attemptId: string) { return pick(await this.invoke('backup_poll_auth', { attemptId }), ['linked', 'accountLabel', 'state', 'retryAfterMs', 'verifying']); }
	async setEnabled(enabled: boolean) { await this.selected('backup_set_enabled', { enabled }); }
	async configureKey(passphrase: string) { await this.selected('backup_configure_key', { passphrase }); }
	async setProfileName(name: string) { await this.invoke('backup_set_profile_name', { name }); }
	async runNow() { return pick(await this.selected('backup_run_now'), ['jobId', 'state', 'excluded', 'uploadedVolumes', 'reusedBytes', 'removedVersions', 'removedVolumes', 'cleanupPending']); }
	async list(cursor?: string) {
		const result = await this.selected('backup_list', { cursor }) as { items?: unknown[]; cursor?: string };
		return { items: (result.items ?? []).map(v => pick(v, ['snapshotId', 'size', 'createdAtMs'])), cursor: typeof result.cursor === 'string' ? result.cursor : undefined };
	}
	async previewRestore(snapshotId: string, categories?: string[]) { return pick(await this.selected('backup_preview_restore', categories ? { snapshotId, categories } : { snapshotId }), ['restoreId', 'summary', 'reviewRequired']); }
	async confirmRestore(restoreId: string) { await this.selected('backup_confirm_restore', { restoreId }); }
	async disconnect() { await this.selected('backup_disconnect'); }
}
