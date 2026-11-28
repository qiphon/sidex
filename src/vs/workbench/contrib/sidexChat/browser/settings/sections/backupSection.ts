import type { SettingsSection } from '../sidexSettingsPanel.js';
import { BackupPlatformClient } from '../backupPlatformClient.js';

export class BackupSection implements SettingsSection {
	private disposed = false;
	constructor(private readonly invoke: ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null) {}
	render(container: HTMLElement): void {
		const title = document.createElement('h2');
		title.textContent = '百度云备份';
		container.appendChild(title);
		const desc = document.createElement('p');
		desc.textContent = '将允许同步的用户配置加密备份到百度网盘。不会备份项目文件、API 密钥或登录凭据。首次使用需授权并设置独立备份密码。';
		container.appendChild(desc);
		const status = document.createElement('p');
		status.setAttribute('role', 'status');
		container.appendChild(status);
		if (!this.invoke) { status.textContent = '请在 SideX 桌面版使用此功能。'; return; }
		const api = new BackupPlatformClient(this.invoke);
		const buttons = document.createElement('div');
		buttons.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin:12px 0';
		container.appendChild(buttons);
		const key = document.createElement('input');
		key.type = 'password'; key.autocomplete = 'new-password'; key.placeholder = '备份密码（至少 8 字节）';
		container.appendChild(key);
		const name = document.createElement('input');
		name.type = 'text'; name.maxLength = 128; name.placeholder = '用于备份的用户显示名称（可选）';
		container.appendChild(name);
		let pending = false;
		const refresh = async () => {
			const s = await api.status();
			if (!this.disposed) { status.textContent = [s.linked ? '已连接' : '未连接', s.enabled ? '自动备份已开启' : '自动备份已关闭', s.state, s.lastSuccessMs ? new Date(Number(s.lastSuccessMs)).toLocaleString() : '', s.errorCode].filter(Boolean).join(' · '); }
		};
		const button = (label: string, action: () => Promise<void>) => {
			const b = document.createElement('button');
			b.className = 'monaco-button'; b.style.width = 'auto'; b.textContent = label;
			b.addEventListener('click', async () => {
				if (pending || this.disposed) { return; }
				pending = true;
				status.textContent = '正在处理…';
				try { await action(); await refresh(); }
				catch (e) { if (!this.disposed) { status.textContent = typeof e === 'string' ? e : '操作失败，请重试。'; } }
				finally { pending = false; }
			});
			buttons.appendChild(b);
		};
		button('连接百度网盘', async () => {
			const a = await api.beginAuth();
			const u = new URL(String(a.authorizationUrl));
			if (u.protocol !== 'https:' || u.hostname !== 'openapi.baidu.com' || u.pathname !== '/oauth/2.0/authorize' || u.username || u.password) { throw '无效的百度授权地址'; }
			await this.invoke!('backup_open_auth', { attemptId: a.attemptId });
			for (let i = 0; i < 120 && !this.disposed; i++) {
				await new Promise<void>(resolve => setTimeout(resolve, 3000));
				if (this.disposed) { return; }
				const result = await api.pollAuth(String(a.attemptId));
				if (result.linked) { return; }
				if (result.state !== 'pending') { throw '授权未完成'; }
			}
			throw '授权等待超时';
		});
		button('设置备份密码', async () => {
			if (!window.confirm('请妥善保存备份密码。更换密码后，旧备份仍需使用原密码才能恢复。')) { return; }
			const value = key.value; key.value = ''; await api.configureKey(value);
		});
		button('保存用户显示名称', async () => { await api.setProfileName(name.value); });
		button('开启自动备份', () => api.setEnabled(true));
		button('关闭自动备份', () => api.setEnabled(false));
		button('立即备份', async () => { await api.runNow(); });
		button('刷新状态', refresh);
		button('解除连接', async () => { if (window.confirm('解除连接并停止自动备份？云端已有备份不会被删除。')) { await api.disconnect(); } });
		const list = document.createElement('div');
		container.appendChild(list);
		let cursor: string | undefined;
		const loadPage = async (next: boolean) => {
			if (next && !cursor) { return; }
			const result = await api.list(next ? cursor : undefined);
			cursor = result.cursor;
			if (!next) { list.replaceChildren(); }
			for (const item of result.items) {
				const row = document.createElement('p');
				row.textContent = `${item.snapshotId} · ${item.size} bytes `;
				const restore = document.createElement('button');
				restore.textContent = '恢复';
				restore.onclick = async () => {
					if (pending || this.disposed) { return; }
					pending = true;
					try {
						const preview = await api.previewRestore(String(item.snapshotId));
						if (window.confirm(String(preview.summary))) { await api.confirmRestore(String(preview.restoreId)); await refresh(); }
					} catch (e) { status.textContent = typeof e === 'string' ? e : '恢复失败'; }
					finally { pending = false; }
				};
				row.appendChild(restore); list.appendChild(row);
			}
		};
		button('查看历史备份', () => loadPage(false));
		button('下一页备份', () => loadPage(true));
		void refresh().catch(() => { status.textContent = '无法读取备份状态'; });
	}
	dispose(): void { this.disposed = true; }
}
