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
		desc.textContent = '登录百度网盘，设置独立的备份密码，再选择备份内容。备份在本机加密后上传。请妥善保管密码，换设备恢复时仍需使用。';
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
		const scope = group('备份范围与频率');
		const cloud = group('云端备份');
		function field(label: string, input: HTMLInputElement, parent = settings) {
			const row = document.createElement('label');
			row.style.cssText = 'display:grid;gap:4px;width:100%;max-width:32rem';
			row.textContent = label;
			input.style.cssText = 'min-width:0;padding:6px 8px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,var(--vscode-panel-border))';
			row.appendChild(input);
			parent.appendChild(row);
		}
		const fileLogin = document.createElement('div');
		fileLogin.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;width:100%';
		const filePassword = document.createElement('input');
		filePassword.type = 'password'; filePassword.autocomplete = 'new-password'; filePassword.maxLength = 4096;
		filePassword.placeholder = '仅 AutoBackup 加密导出文件需要，JSON 留空';
		field('配置文件密码（可选）', filePassword, fileLogin);
		account.appendChild(fileLogin);
		const fileHint = document.createElement('div');
		fileHint.className = 'sidex-settings-row-description';
		fileHint.textContent = '可选 AutoBackup 加密导出文件，或含 appKey、secretKey 和可选 appName 的 JSON。仅选择可信文件。没有有效登录令牌时将提示使用设备码授权。也可在下方手动输入应用凭据。';
		account.appendChild(fileHint);
		let appName = 'sidex';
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
				status.dataset.linked = String(s.linked === true);
				appName = typeof s.appName === 'string' ? s.appName : 'sidex';
				for (const {button, type} of controls) { button.disabled = type === 'linked' ? s.linked !== true : !state[type]; }
				key.disabled = name.disabled = !state.configure;
				status.textContent = [s.linked ? `已连接：${s.accountLabel || '百度网盘'}` : '请先登录百度网盘', s.authConfigured === false ? '请先填写并保存本机应用凭据。' : '本机应用凭据已保存', s.linked && !s.keyConfigured ? '请设置备份密码' : '', s.enabled ? '自动备份已开启' : '自动备份已关闭', s.lastSuccessMs ? `最近成功：${new Date(Number(s.lastSuccessMs)).toLocaleString()}` : '', s.errorCode].filter(Boolean).join(' · ');
			}
		};
		const scopeResult = document.createElement('div');
		scopeResult.setAttribute('role', 'status');
		scopeResult.style.width = '100%';
		const button = (label: string, action: () => Promise<void>, type?: typeof controls[number]['type'], target?: HTMLElement) => {
			const b = document.createElement('button');
			b.className = 'monaco-button'; b.style.width = 'auto'; b.textContent = label;
			if (type) { b.disabled = true; controls.push({ button: b, type }); }
			b.addEventListener('click', async () => {
				if (pending || this.disposed) { return; }
				pending = true;
				const message = scope.contains(b) ? scopeResult : cloud.contains(b) ? feedback : status;
				message.textContent = '正在处理…';
				try {
					await action();
					await refresh();
					if (message.textContent === '正在处理…') { message.textContent = ''; }
				} catch (e) {
					if (!this.disposed) { message.textContent = typeof e === 'string' ? e : e instanceof Error ? e.message : '操作失败，请重试。'; }
				} finally { pending = false; }
			});
			const parent = type === 'configure' ? settings : type === 'login' || !type || label === '退出登录' ? account : cloud;
			(target ?? parent).appendChild(b);
			return b;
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
		const login = async (mode: 'device' | 'directory' | 'standard') => {
			const device = mode === 'device';
			if (mode === 'standard' && !window.confirm('标准授权可能允许访问应用目录以外的网盘文件。SideX 仅使用备份目录。是否继续？')) { return; }
			const dialog = document.createElement('dialog');
			dialog.style.cssText = 'max-width:460px;padding:24px;border:1px solid var(--vscode-widget-border);background:var(--vscode-editor-background);color:var(--vscode-editor-foreground)';
			const heading = document.createElement('h2'); heading.textContent = '登录百度网盘';
			const instructions = document.createElement('p');
			instructions.textContent = device
				? `打开百度授权页，输入下方设备码并确认授权。设备码授权可能允许访问应用目录之外的文件，SideX 仅使用 /apps/${appName} 下的备份目录。`
				: `请在这台电脑的浏览器中登录百度网盘，授权访问 /apps/${appName}，然后返回 SideX。`;
			const message = document.createElement('p'); message.setAttribute('role', 'status'); message.textContent = '正在准备授权…';
			const open = document.createElement('button');
			open.textContent = device ? '打开百度授权页' : '重新打开百度登录页';
			open.disabled = true;
			const cancel = document.createElement('button'); cancel.textContent = '取消登录';
			dialog.setAttribute('aria-label', heading.textContent);
			const actions = document.createElement('div');
			actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin-top:16px';
			open.className = 'monaco-button'; cancel.className = 'monaco-button secondary';
			open.style.width = cancel.style.width = 'auto';
			actions.append(open, cancel);
			dialog.append(heading, instructions, message, actions); container.appendChild(dialog);
			let cancelled = false; let id: string | undefined; let completed = false;
			let wake: (() => void) | undefined;
			const stop = () => {
				cancelled = true;
				wake?.();
				if (dialog.open) { dialog.close(); }
			};
			this.cancelLogin = stop;
			cancel.onclick = stop; dialog.addEventListener('cancel', event => { event.preventDefault(); stop(); });
			try {
				dialog.showModal();
				const a = device ? await api.beginDeviceAuth() : await api.beginAuth(mode === 'standard');
				if (typeof a.attemptId !== 'string' || !a.attemptId) { throw new Error('无效的授权会话'); }
				id = a.attemptId;
				if (cancelled || this.disposed) { return; }
				if (device) {
					if (typeof a.userCode !== 'string' || !a.userCode) { throw new Error('未获取到百度设备码，请重试。'); }
					const code = document.createElement('code');
					code.textContent = a.userCode;
					code.style.cssText = 'font-size:22px;letter-spacing:2px;user-select:all;-webkit-user-select:all';
					const copy = document.createElement('button');
					copy.className = 'monaco-button secondary';
					copy.style.cssText = 'width:auto;margin-left:12px';
					copy.textContent = '复制设备码';
					copy.onclick = async () => {
						try { await navigator.clipboard.writeText(code.textContent!); copy.textContent = '已复制'; }
						catch { message.textContent = '请选中设备码手动复制。'; }
					};
					message.before(code, copy);
					message.textContent = '等待授权，完成后会自动连接。请勿向他人提供设备码。';
				} else {
					await api.openAuth(id);
					message.textContent = '等待授权。若百度提示回调地址错误，请取消后选择“登录百度网盘”使用设备码。';
				}
				open.disabled = false;
				open.onclick = () => {
					if (id && !cancelled) {
						void api.openAuth(id).catch(() => {
							message.textContent = device ? '无法打开浏览器，请手动访问 https://openapi.baidu.com/device 并输入设备码。' : '无法打开登录页，请重试。';
						});
					}
				};
				// The native session owns the expiry and Baidu's minimum polling interval.
				let delay = a.retryAfterMs;
				while (!cancelled && !this.disposed) {
					await new Promise<void>(resolve => {
						const timer = setTimeout(resolve, typeof delay === 'number' ? Math.max(1000, delay) : 3000);
						wake = () => { clearTimeout(timer); resolve(); };
					});
					if (cancelled || this.disposed) { return; }
					const result = await api.pollAuth(id);
					if (result.linked === true) { completed = true; return; }
					if (result.state !== 'pending') { throw new Error('授权未完成，请重新登录'); }
					delay = result.retryAfterMs;
				}
			} finally {
				if (!completed && id) { await api.cancelAuth(id).catch(() => {}); }
				if (dialog.open) { dialog.close(); } dialog.remove(); this.cancelLogin = undefined;
			}
		};
		button('选择配置文件登录', async () => {
			if (status.dataset.linked === 'true' && !window.confirm('使用所选文件重新登录？切换应用或账号后需要重新开启自动备份。')) { return; }
			const password = filePassword.value;
			filePassword.value = '';
			const result = await api.importLogin(password);
			if (this.disposed || result.cancelled) { return; }
			appKey.value = ''; secretKey.value = ''; list.replaceChildren(); cursor = undefined;
			await refresh();
			if (result.linked !== true) { await login('device'); }
		}, undefined, fileLogin);
		button('登录百度网盘', () => login('device'), 'login');
		const alternatives = document.createElement('details');
		alternatives.style.width = '100%';
		const summary = document.createElement('summary');
		summary.textContent = '其他登录方式（需要配置回调地址）';
		const hint = document.createElement('p');
		hint.textContent = '如需将权限限定在应用目录，可选择目录授权。两种方式均需应用维护者配置本机回调。若出现 redirect_uri_mismatch，请使用上方的设备码登录。';
		const methods = document.createElement('div');
		methods.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';
		button('使用目录授权登录', () => login('directory'), 'login', methods);
		button('使用标准授权登录', () => login('standard'), 'login', methods);
		alternatives.append(summary, hint, methods);
		account.appendChild(alternatives);
		button('设置备份密码', async () => {
			if (!window.confirm('请妥善保存备份密码。更换密码后，旧备份仍需使用原密码才能恢复。')) { return; }
			const value = key.value; key.value = ''; await api.configureKey(value);
		}, 'configure');
		button('保存用户显示名称', async () => { await api.setProfileName(name.value); }, 'configure');
		function option(text: string) {
			const label = document.createElement('label');
			label.style.cssText = 'display:flex;gap:6px;align-items:center';
			const checkbox = document.createElement('input');
			checkbox.type = 'checkbox';
			label.append(checkbox, text);
			scope.appendChild(label);
			return checkbox;
		}
		const includeSettings = option('全部 SideX 配置');
		const includeExtensions = option('所有扩展（含内置扩展）');
		const interval = document.createElement('input');
		interval.type = 'number'; interval.min = '1'; interval.max = '525600'; interval.step = '1';
		field('自动备份检查间隔（分钟，1 至 525600）', interval, scope);
		const help = document.createElement('div');
		help.className = 'sidex-settings-row-description';
		help.textContent = 'SideX 运行时定期检查，仅在内容变化后上传。配置包括设置、快捷键、代码片段、用户配置文件和自定义规则等。系统凭据库、登录文件和缓存不在配置范围内。';
		const folderHint = document.createElement('div');
		folderHint.className = 'sidex-settings-row-description';
		folderHint.textContent = '文件夹增删立即生效。将递归备份普通文件，包括隐藏文件和 .env，跳过符号链接。请先检查是否包含敏感数据。恢复时另存到 SideX 数据目录下的 backup/recovered。';
		const folderList = document.createElement('div');
		folderList.style.cssText = 'display:grid;width:100%;gap:6px';
		scope.append(help);
		const refreshOptions = async (foldersOnly = false) => {
			const options = await api.options();
			if (this.disposed) { return; }
			if (!foldersOnly) {
				includeSettings.checked = options.settings;
				includeExtensions.checked = options.extensions;
				interval.value = String(options.intervalMinutes);
			}
			if (options.legacy) { scopeResult.textContent = '当前仍仅备份基础配置。请先保存新范围，再添加文件夹。'; }
			addFolder.disabled = !!options.legacy;
			folderList.replaceChildren();
			for (const [index, path] of options.folders.entries()) {
				const row = document.createElement('div');
				row.style.cssText = 'display:flex;align-items:center;gap:8px';
				const name = document.createElement('span');
				name.style.cssText = 'flex:1;overflow-wrap:anywhere';
				name.textContent = path;
				row.appendChild(name);
				button('移除', async () => {
					await api.removeFolder(index);
					await refreshOptions(true);
					scopeResult.textContent = '已从备份范围移除文件夹，原文件保留。';
				}, undefined, row);
				folderList.appendChild(row);
			}
		};
		button('保存范围和频率', async () => {
			const minutes = interval.valueAsNumber;
			if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525600) {
				scopeResult.textContent = '请输入 1 至 525600 之间的整数分钟数。';
				interval.focus();
				return;
			}
			await api.setOptions(includeSettings.checked, includeExtensions.checked, minutes);
			scopeResult.textContent = `已保存备份范围，每 ${minutes} 分钟检查一次。`;
			await refreshOptions();
		}, undefined, scope);
		scope.append(folderHint, folderList);
		const addFolder = button('添加文件夹', async () => {
			if (await api.addFolder()) {
				await refreshOptions(true);
				scopeResult.textContent = '已添加文件夹。';
			}
		}, undefined, scope);
		addFolder.disabled = true;
		scope.appendChild(scopeResult);
		void refreshOptions().catch(() => { scopeResult.textContent = '无法读取备份范围。'; });
		button('开启自动备份', () => api.setEnabled(true), 'upload');
		button('关闭自动备份', () => api.setEnabled(false), 'linked');
		button('立即备份', async () => {
			const result = await api.runNow();
			feedback.textContent = result.state === 'success' ? '备份已加密上传至百度网盘。' : result.state === 'unchanged' ? '备份内容没有变化，无需重复上传。' : result.state === 'waiting' ? '备份等待重试或调度，请稍后查看。' : '本次未上传备份。';
		}, 'upload');
		button('查看备份范围', async () => {
			const coverage = await api.coverage();
			const labels: Record<string, string> = { profile: '显示名称', settings: '配置', keybindings: '快捷键', snippets: '代码片段', extensions: '扩展', folders: '指定文件夹' };
			feedback.textContent = coverage.categories.filter(c => Object.hasOwn(labels, String(c.id))).map(c => `${labels[String(c.id)]} ${c.count} 项（${Math.ceil(Number(c.bytes) / 1024)} KiB）`).join(' · ') || '未发现可备份配置。';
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
			if (!next && result.items.length === 0 && !cursor) { list.textContent = '没有云端备份。'; }
			for (const item of result.items) {
				const row = document.createElement('p');
				row.textContent = `${item.createdAtMs ? new Date(Number(item.createdAtMs)).toLocaleString() : item.snapshotId} · 备份入口文件 ${Math.ceil(Number(item.size) / 1024)} KiB `;
				const restore = document.createElement('button');
				restore.textContent = '恢复';
				restore.onclick = async () => {
					if (pending || this.disposed) { return; }
					pending = true;
					try {
						const preview = await api.previewRestore(String(item.snapshotId));
						if (window.confirm(String(preview.summary))) {
							feedback.textContent = '正在下载并校验备份…';
							await api.confirmRestore(String(preview.restoreId));
							feedback.textContent = '恢复完成，请重启 SideX。';
							await refresh();
						}
					} catch (e) { feedback.textContent = typeof e === 'string' ? e : '恢复失败'; }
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
