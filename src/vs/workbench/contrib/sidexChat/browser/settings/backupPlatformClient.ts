type BackupInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type Fields = Record<string, unknown>;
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
	async status() { return pick(await this.invoke('backup_status'), ['linked', 'enabled', 'state', 'lastSuccessMs', 'accountLabel', 'errorCode']); }
	async beginAuth() { return pick(await this.invoke('backup_begin_auth'), ['authorizationUrl', 'attemptId']); }
	async pollAuth(attemptId: string) { return pick(await this.invoke('backup_poll_auth', { attemptId }), ['linked', 'accountLabel', 'state']); }
	async setEnabled(enabled: boolean) { await this.invoke('backup_set_enabled', { enabled }); }
	async configureKey(passphrase: string) { await this.invoke('backup_configure_key', { passphrase }); }
	async setProfileName(name: string) { await this.invoke('backup_set_profile_name', { name }); }
	async runNow() { return pick(await this.invoke('backup_run_now'), ['jobId', 'state']); }
	async list(cursor?: string) {
		const result = await this.invoke('backup_list', { cursor }) as { items?: unknown[]; cursor?: string };
		return { items: (result.items ?? []).map(v => pick(v, ['snapshotId', 'size', 'createdAtMs'])), cursor: typeof result.cursor === 'string' ? result.cursor : undefined };
	}
	async previewRestore(snapshotId: string) { return pick(await this.invoke('backup_preview_restore', { snapshotId }), ['restoreId', 'summary']); }
	async confirmRestore(restoreId: string) { await this.invoke('backup_confirm_restore', { restoreId }); }
	async disconnect() { await this.invoke('backup_disconnect'); }
}
