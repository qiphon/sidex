import { invoke } from '@tauri-apps/api/core';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { dirname } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { onDidLogFormat } from '../../../../editor/contrib/format/browser/formatLog.js';
import type { ILogService } from '../../../../platform/log/common/log.js';

export class LocalFormatLog extends Disposable {
	private loggerId?: string;
	private file?: URI;
	private pending = Promise.resolve();

	constructor(log: ILogService, private readonly call = invoke) {
		super();
		// Keep disk I/O off the formatting path and preserve completion order.
		this._register(onDidLogFormat(({ message, failed, logged }) => {
			if (!logged) { log[failed ? 'error' : 'info'](message); }
			this.pending = this.pending.then(async () => {
				const file = await this.path();
				this.loggerId ??= await this.call<string>('log_create_logger', {
					name: 'format', filepath: file.fsPath, rotating: true, donotUseFormatters: false, level: 2
				});
				if (!this.loggerId) { throw new Error(); }
				await this.call('log_write', { loggerId: this.loggerId, message, level: failed ? 4 : 2 });
			}).catch(async () => {
				await this.drop();
				log.warn('[SideX-FormatLog] Cannot write local format log. See Window output.');
			});
		}));
	}

	private async drop(): Promise<void> {
		const loggerId = this.loggerId;
		this.loggerId = undefined;
		if (loggerId) { await this.call('log_drop', { loggerId }).catch(() => undefined); }
	}

	override dispose(): void {
		super.dispose();
		this.pending = this.pending.then(() => this.drop());
	}

	private async path(): Promise<URI> {
		if (!this.file) {
			const data = await this.call<string>('get_user_data_dir');
			// Outside UserData, so paths in diagnostics never become profile settings.
			this.file = URI.joinPath(dirname(URI.file(data)), 'logs', 'format.log');
		}
		return this.file;
	}

	async resource(): Promise<URI> {
		await this.pending;
		return this.path();
	}
}
