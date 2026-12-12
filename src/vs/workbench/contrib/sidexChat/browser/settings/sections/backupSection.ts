import type { SettingsSection } from '../sidexSettingsPanel.js';
import { BackupPlatformClient, backupControls } from '../backupPlatformClient.js';

export class BackupSection implements SettingsSection {
	private disposed = false;
	private cancelLogin?: () => void;
	constructor(private readonly invoke: ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null) {}
	render(container: HTMLElement): void {
		const title = document.createElement('h2');
		title.textContent = '百度云备份';
		container.appendChild(title);
		const desc = document.createElement('p');
		desc.textContent = '先登录百度网盘，再设置独立加密密码。支持 V2 用户设置、快捷键、代码片段及显示名称；不读取账号凭据库、项目源码或插件文件。请确认代码片段中没有敏感内容。';
		container.appendChild(desc);
		const status = document.createElement('p');
		status.setAttribute('role', 'status');
		container.appendChild(status);
		const feedback = document.createElement('p'); feedback.setAttribute('role', 'status'); container.appendChild(feedback);
		if (!this.invoke) { status.textContent = '请在 SideX 桌面版使用此功能。'; return; }
		const api = new BackupPlatformClient(this.invoke);
		function group(title: string) {
			const box = document.createElement('fieldset');
			box.style.cssText = 'min-width:0;margin:16px 0;padding:12px;border:1px solid var(--vscode-widget-border,var(--vscode-panel-border));border-radius:4px';
			const legend = document.createElement('legend');
			legend.textContent = title;
			box.appendChild(legend);
			const body = document.createElement('div');
			body.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:8px';
			box.appendChild(body);
			container.appendChild(box);
			return body;
		}
		const account = group('网盘账号');
		account.parentElement!.insertBefore(status, account);
		const settings = group('备份设置');
		const cloud = group('云端备份');
		function field(label: string, input: HTMLInputElement, parent = settings) {
			const row = document.createElement('label');
			row.style.cssText = 'display:grid;gap:4px;width:100%;max-width:32rem';
			row.textContent = label;
			input.style.cssText = 'min-width:0;padding:6px 8px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,var(--vscode-panel-border))';
			row.appendChild(input);
			parent.appendChild(row);
		}
		const appKey = document.createElement('input');
		const secretKey = document.createElement('input');
		for (const input of [appKey, secretKey]) {
			input.type = 'password'; input.autocomplete = 'new-password'; input.maxLength = 512; input.spellcheck = false;
		}
		field('AppKey', appKey, account);
		field('SecretKey', secretKey, account);
		const key = document.createElement('input');
		key.type = 'password'; key.autocomplete = 'new-password'; key.placeholder = '备份密码（至少 8 字节）';
		field('备份加密密码', key);
		const name = document.createElement('input');
		name.type = 'text'; name.maxLength = 128; name.placeholder = '用于备份的用户显示名称（可选）';
		key.disabled = name.disabled = true;
		field('用户显示名称', name);
		let pending = false;
		const controls: { button: HTMLButtonElement; type: 'login' | 'configure' | 'upload' | 'history' | 'linked' }[] = [];
		const refresh = async () => {
			const s = await api.status();
			if (!this.disposed) {
				const state = backupControls(s);
				for (const {button, type} of controls) { button.disabled = type === 'linked' ? s.linked !== true : !state[type]; }
				key.disabled = name.disabled = !state.configure;
				status.textContent = [s.linked ? `已连接：${s.accountLabel || '百度网盘'}` : '请先登录百度网盘', s.authConfigured === false ? '请先填写并保存本机应用凭据。' : '本机应用凭据已保存', s.linked && !s.keyConfigured ? '请设置备份密码' : '', s.enabled ? '自动备份已开启' : '自动备份已关闭', s.lastSuccessMs ? `最近成功：${new Date(Number(s.lastSuccessMs)).toLocaleString()}` : '', s.errorCode].filter(Boolean).join(' · ');
			}
		};
		const button = (label: string, action: () => Promise<void>, type?: typeof controls[number]['type']) => {
			const b = document.createElement('button');
			b.className = 'monaco-button'; b.style.width = 'auto'; b.textContent = label;
			if (type) { b.disabled = true; controls.push({ button: b, type }); }
			b.addEventListener('click', async () => {
				if (pending || this.disposed) { return; }
				pending = true;
				status.textContent = '正在处理…';
				try { await action(); await refresh(); }
				catch (e) { if (!this.disposed) { status.textContent = typeof e === 'string' ? e : e instanceof Error ? e.message : '操作失败，请重试。'; } }
				finally { pending = false; }
			});
			const parent = type === 'configure' ? settings : type === 'login' || !type || label === '退出登录' ? account : cloud;
			parent.appendChild(b);
		};
		button('保存应用凭据', async () => {
			const app = appKey.value.trim(), secret = secretKey.value.trim();
			if (!app || !secret) { throw new Error('请完整填写 AppKey 和 SecretKey。'); }
			try { await api.configureApp(app, secret); }
			finally { appKey.value = ''; secretKey.value = ''; }
		});
		button('清除本机应用凭据', async () => {
			if (window.confirm('清除本机 AppKey、SecretKey 和登录令牌，并停止自动备份？')) {
				await api.forgetApp(); appKey.value = ''; secretKey.value = ''; list.replaceChildren(); cursor = undefined;
			}
		});
		const login = async (standard: boolean) => {
			if (standard && !window.confirm('标准授权可能允许访问应用目录以外的网盘文件。SideX 仅使用备份目录。是否继续？')) { return; }
			const dialog = document.createElement('dialog');
			dialog.style.cssText = 'max-width:460px;padding:24px;border:1px solid var(--vscode-widget-border);background:var(--vscode-editor-background);color:var(--vscode-editor-foreground)';
			const heading = document.createElement('h2'); heading.textContent = '登录百度网盘';
			const instructions = document.createElement('p'); instructions.textContent = '请在这台电脑的浏览器中登录百度网盘，授权访问 /apps/sidex，然后返回 SideX。';
			const message = document.createElement('p'); message.setAttribute('role', 'status'); message.textContent = '正在准备授权…';
			const reopen = document.createElement('button'); reopen.textContent = '重新打开百度登录页'; reopen.disabled = true;
			const cancel = document.createElement('button'); cancel.textContent = '取消登录';
			dialog.setAttribute('aria-label', heading.textContent);
			const actions = document.createElement('div');
			actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin-top:16px';
			reopen.className = 'monaco-button'; cancel.className = 'monaco-button secondary';
			reopen.style.width = cancel.style.width = 'auto';
			actions.append(reopen, cancel);
			dialog.append(heading, instructions, message, actions); container.appendChild(dialog);
			let cancelled = false; let id: string | undefined; let completed = false;
			const stop = () => { cancelled = true; if (id) { void api.cancelAuth(id).catch(() => {}); } if (dialog.open) { dialog.close(); } };
			this.cancelLogin = stop;
			cancel.onclick = stop; dialog.addEventListener('cancel', event => { event.preventDefault(); stop(); });
			try {
				dialog.showModal();
				const a = await api.beginAuth(standard);
				if (typeof a.attemptId !== 'string' || !a.attemptId) { throw new Error('无效的授权会话'); }
				id = a.attemptId;
				if (cancelled || this.disposed) { return; }
				await api.openAuth(id);
				reopen.disabled = false; reopen.onclick = () => { if (id && !cancelled) { void api.openAuth(id).catch(() => { message.textContent = '无法打开登录页，请重试。'; }); } };
				message.textContent = standard ? '等待百度标准授权…' : '等待百度目录授权。如果网页提示“操作失败”，请取消登录后选择“使用标准授权登录”。';
				for (let i = 0; i < 120; i++) {
					await new Promise<void>(resolve => setTimeout(resolve, 3000));
					if (cancelled || this.disposed) { return; }
					const result = await api.pollAuth(id);
					if (result.linked === true) { completed = true; return; }
					if (result.state !== 'pending') { throw new Error('授权未完成，请重新登录'); }
				}
				throw new Error('授权等待超时，请重新登录');
			} finally {
				if (!completed && id) { await api.cancelAuth(id).catch(() => {}); }
				if (dialog.open) { dialog.close(); } dialog.remove(); this.cancelLogin = undefined;
			}
		};
		button('登录百度网盘', () => login(false), 'login');
		button('使用标准授权登录', () => login(true), 'login');
		const hint = document.createElement('p');
		hint.textContent = '若目录授权页提示“操作失败”，请取消登录后尝试标准授权。标准授权可能允许访问应用目录之外的文件。';
		account.appendChild(hint);
		button('设置备份密码', async () => {
			if (!window.confirm('请妥善保存备份密码。更换密码后，旧备份仍需使用原密码才能恢复。')) { return; }
			const value = key.value; key.value = ''; await api.configureKey(value);
		}, 'configure');
		button('保存用户显示名称', async () => { await api.setProfileName(name.value); }, 'configure');
		button('开启自动备份', () => api.setEnabled(true), 'upload');
		button('关闭自动备份', () => api.setEnabled(false), 'linked');
		button('立即备份', async () => {
			const result = await api.runNow();
			feedback.textContent = result.state === 'success' ? '备份已加密上传至百度网盘。' : result.state === 'unchanged' ? '配置没有变化，无需重复上传。' : result.state === 'waiting' ? '备份等待重试或调度，请稍后查看。' : '本次未上传备份。';
		}, 'upload');
		button('查看备份范围', async () => {
			const coverage = await api.coverage();
			const supported = new Set(['profile', 'settings', 'keybindings', 'snippets']);
			feedback.textContent = coverage.categories.filter(c => supported.has(String(c.id))).map(c => `${c.id}: ${c.count} 项`).join(' · ') || '未发现可备份配置。';
		}, 'configure');
		button('刷新状态', refresh);
		button('退出登录', async () => { if (window.confirm('解除连接并停止自动备份？云端已有备份不会被删除。')) { await api.disconnect(); list.replaceChildren(); cursor = undefined; } }, 'linked');
		const list = document.createElement('div');
		cloud.parentElement!.append(feedback, list);
		let cursor: string | undefined;
		const loadPage = async (next: boolean) => {
			if (next && !cursor) { return; }
			const result = await api.list(next ? cursor : undefined);
			cursor = result.cursor;
			if (!next) { list.replaceChildren(); }
			if (!next && result.items.length === 0 && !cursor) { list.textContent = '没有云端配置备份。'; }
			for (const item of result.items) {
				const row = document.createElement('p');
				row.textContent = `${item.createdAtMs ? new Date(Number(item.createdAtMs)).toLocaleString() : item.snapshotId} · ${Math.round(Number(item.size) / 1024)} KB `;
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
		button('查看历史备份', () => loadPage(false), 'history');
		button('下一页备份', () => loadPage(true), 'history');
		void refresh().catch(() => { status.textContent = '无法读取备份状态'; });
	}
	dispose(): void { this.disposed = true; this.cancelLogin?.(); }
}
