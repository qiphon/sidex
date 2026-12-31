import './backupSection.css';
import { attachSettingsList } from '../settingsList.js';
import type { SettingsSection } from '../sidexSettingsPanel.js';
import { BackupPlatformClient, backupControls } from '../backupPlatformClient.js';

const providers: Record<string, { label: string; endpoint?: string; hint?: string; placeholder?: string }> = {
	baidu: { label: '百度网盘' },
	'123pan': {
		label: '123 云盘', endpoint: 'https://webdav.123pan.cn/webdav/',
		hint: '在 123 云盘的「工具中心 → 第三方挂载」开启 WebDAV，使用手机号和应用密码。此服务可能需要会员。'
	},
	jianguoyun: {
		label: '坚果云', endpoint: 'https://dav.jianguoyun.com/dav/',
		hint: '在坚果云「账户信息 → 安全选项 → 第三方应用管理」添加应用，使用账号邮箱和应用密码。'
	},
	synology: {
		label: '群晖 NAS', placeholder: 'https://nas.example.com:5006/共享文件夹/',
		hint: '在群晖 WebDAV Server 开启 HTTPS，填写含共享文件夹的地址。建议使用仅可读写该文件夹的专用账号。'
	},
	webdav: {
		label: '自定义 WebDAV', placeholder: 'https://cloud.example.com/dav/',
		hint: '填写可读写的 WebDAV 目录地址和凭据。请使用 HTTPS 和受信任的服务器证书。'
	}
};

function skippedNotice(count: unknown): string {
	return typeof count === 'number' && count > 0 ? ` 已跳过 ${count} 项（符号链接、特殊文件或已排除的文件）。` : '';
}

export class BackupSection implements SettingsSection {
	private disposed = false;
	private cancelLogin?: () => void;
	constructor(private readonly invoke: ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null) {}
	render(container: HTMLElement): void {
		container.classList.add('sidex-backup');
		const title = document.createElement('h2');
		title.textContent = '云盘备份';
		container.appendChild(title);
		const desc = document.createElement('p');
		desc.className = 'backup-hint';
		desc.textContent = '备份在本机加密后上传到所选网盘。请妥善保管备份加密密码，换设备恢复时仍需使用。';
		container.appendChild(desc);
		const status = document.createElement('p');
		status.setAttribute('role', 'status');
		container.appendChild(status);
		const feedback = document.createElement('p');
		feedback.setAttribute('role', 'status');
		if (!this.invoke) { status.textContent = '请在 SideX 桌面版使用此功能。'; return; }
		const api = new BackupPlatformClient(this.invoke);
		function row(parent: HTMLElement, className = 'backup-actions') {
			const element = document.createElement('div');
			element.className = className;
			parent.appendChild(element);
			return element;
		}
		function group(title: string) {
			const box = document.createElement('fieldset');
			const legend = document.createElement('legend');
			legend.textContent = title;
			box.appendChild(legend);
			container.appendChild(box);
			return row(box, 'backup-group');
		}
		function field(label: string, input: HTMLInputElement | HTMLSelectElement, parent: HTMLElement) {
			const wrapper = document.createElement('label');
			wrapper.className = 'backup-field';
			wrapper.textContent = label;
			wrapper.appendChild(input);
			parent.appendChild(wrapper);
		}
		const connection = group('网盘账号');
		const provider = document.createElement('select');
		provider.disabled = true;
		for (const [id, preset] of Object.entries(providers)) {
			provider.add(new Option(preset.label, id));
		}
		field('备份服务', provider, row(connection, 'backup-row'));
		connection.appendChild(status);
		const sessionActions = row(connection);
		const signIn = row(connection, 'backup-group');
		const dav = row(connection, 'backup-group');
		dav.hidden = true;
		const davHint = document.createElement('p');
		davHint.className = 'backup-hint';
		dav.appendChild(davHint);
		const endpoint = document.createElement('input');
		endpoint.type = 'url';
		endpoint.spellcheck = false;
		field('WebDAV 地址', endpoint, row(dav, 'backup-row'));
		const davLogin = row(dav, 'backup-row');
		const username = document.createElement('input');
		const password = document.createElement('input');
		username.autocomplete = 'off';
		username.spellcheck = false;
		password.type = 'password';
		password.autocomplete = 'new-password';
		field('WebDAV 账号', username, davLogin);
		field('应用密码', password, davLogin);
		let active = '';
		let automatic = false;
		const fileLogin = row(signIn, 'backup-row');
		const filePassword = document.createElement('input');
		filePassword.type = 'password'; filePassword.autocomplete = 'new-password'; filePassword.maxLength = 4096;
		filePassword.placeholder = '加密导出文件密码，JSON 留空';
		field('配置文件密码（可选）', filePassword, fileLogin);
		const fileHint = document.createElement('div');
		fileHint.className = 'backup-hint';
		fileHint.textContent = '请选择可信的 AutoBackup 加密文件或 JSON（含 appKey、secretKey，可选 appName）。无有效令牌时需使用设备码授权，也可在下方手动填写凭据。';
		signIn.appendChild(fileHint);
		const account = row(signIn, 'backup-row');
		const credentialActions = row(signIn);
		let appName = 'sidex';
		const appKey = document.createElement('input');
		const secretKey = document.createElement('input');
		for (const input of [appKey, secretKey]) {
			input.type = 'password'; input.autocomplete = 'new-password'; input.maxLength = 512; input.spellcheck = false;
		}
		field('AppKey', appKey, account);
		field('SecretKey', secretKey, account);
		const directoryRow = row(signIn, 'backup-row');
		const directory = document.createElement('input');
		directory.type = 'text'; directory.maxLength = 128; directory.spellcheck = false;
		directory.placeholder = '使用百度开放平台登记的应用名，默认 sidex';
		field('应用目录名（可选）', directory, directoryRow);
		const settings = group('备份设置');
		const passwordRow = row(settings, 'backup-row');
		const profileRow = row(settings, 'backup-row');
		const scope = group('备份范围与频率');
		const cloud = group('云端备份');
		const cloudActions = row(cloud);
		const key = document.createElement('input');
		key.type = 'password'; key.autocomplete = 'new-password'; key.placeholder = '备份密码（至少 8 字节）';
		field('备份加密密码', key, passwordRow);
		const name = document.createElement('input');
		name.type = 'text'; name.maxLength = 128; name.placeholder = '用于备份的用户显示名称（可选）';
		key.disabled = name.disabled = true;
		field('用户显示名称', name, profileRow);
		let pending = false;
		const controls: { button: HTMLButtonElement; type: 'login' | 'configure' | 'upload' | 'history' | 'linked' }[] = [];
		const refresh = async (unlock = false) => {
			const s = await api.status(unlock);
			if (!this.disposed) {
				const state = backupControls(s);
				const next = typeof s.provider === 'string' && Object.hasOwn(providers, s.provider) ? s.provider : 'baidu';
				const preset = providers[next];
				const baidu = next === 'baidu';
				if (next !== active) {
					active = next;
					provider.value = next;
					clearHistory();
					feedback.textContent = '';
					key.value = appKey.value = secretKey.value = filePassword.value = '';
					username.value = password.value = '';
					endpoint.value = preset.endpoint ?? '';
					endpoint.readOnly = !!preset.endpoint;
					endpoint.placeholder = preset.placeholder ?? '';
					davHint.textContent = preset.hint ?? '';
				}
				const locked = s.state === 'locked';
				unlockButton.hidden = !locked;
				provider.disabled = false;
				if (locked) {
					status.textContent = unlock ? '未能解锁备份凭据，请重试。' : '系统凭据库需要授权，解锁后可查看备份状态。';
					for (const { button } of controls) { button.disabled = true; }
					signIn.hidden = dav.hidden = signInButton.hidden = alternatives.hidden = true;
					key.disabled = name.disabled = true;
					clearHistory();
					return;
				}
				automatic = s.enabled === true;
				signIn.hidden = !baidu;
				dav.hidden = baidu || s.linked === true;
				status.dataset.linked = String(s.linked === true);
				appName = typeof s.appName === 'string' ? s.appName : 'sidex';
				directory.placeholder = `百度开放平台登记的应用名，当前为 ${appName}`;
				directory.disabled = saveDirectory.disabled = s.linked === true || s.authConfigured !== true;
				signInButton.hidden = alternatives.hidden = !baidu || s.linked === true;
				for (const {button, type} of controls) { button.disabled = type === 'linked' ? s.linked !== true : !state[type]; }
				key.disabled = name.disabled = !state.configure;
				const accountStatus = baidu
					? (s.linked ? `已连接：${s.accountLabel || '百度网盘'} · /apps/${appName}` : '请先登录百度网盘')
					: (s.linked ? `已连接：${preset.label} · ${s.accountLabel || ''}SideX-backups/v2/` : `请连接${preset.label}`);
				status.textContent = [
					accountStatus,
					baidu ? (s.authConfigured === false ? '请先填写并保存本机应用凭据。' : '本机应用凭据已保存') : '',
					s.linked && !s.keyConfigured ? '请设置备份密码' : '',
					automatic ? '自动备份已开启' : '自动备份已关闭',
					s.lastSuccessMs ? `最近成功：${new Date(Number(s.lastSuccessMs)).toLocaleString()}` : '',
					s.errorCode
				].filter(Boolean).join(' · ');
			}
		};
		const scopeResult = document.createElement('div');
		scopeResult.setAttribute('role', 'status');
		function makeButton(label: string, primary = false) {
			const b = document.createElement('button');
			b.type = 'button';
			b.className = 'sidex-settings-btn';
			b.classList.toggle('sidex-settings-btn-primary', primary);
			b.textContent = label;
			return b;
		}
		const button = (target: HTMLElement, label: string, action: () => Promise<void>, type?: typeof controls[number]['type'], primary = false) => {
			const b = makeButton(label, primary);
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
			target.appendChild(b);
			return b;
		};
		provider.addEventListener('change', async () => {
			const next = provider.value;
			if (pending || this.disposed || (automatic && !window.confirm('切换网盘将停止当前的自动备份。切换后需重新开启，是否继续？'))) {
				provider.value = active;
				return;
			}
			pending = provider.disabled = true;
			try {
				await api.selectProvider(next);
				await refresh();
			} catch (e) {
				provider.value = active;
				status.textContent = typeof e === 'string' ? e : '切换备份服务失败，请刷新状态。';
			} finally {
				pending = provider.disabled = false;
			}
		});
		button(davLogin, '验证并连接', async () => {
			const secret = password.value;
			password.value = '';
			if (!endpoint.value.trim() || !username.value.trim() || !secret) {
				throw new Error('请填写 WebDAV 地址、账号和应用密码。');
			}
			await api.connectWebdav(active, endpoint.value.trim(), username.value.trim(), secret);
			username.value = '';
			clearHistory();
		}, undefined, true);
		button(credentialActions, '保存应用凭据', async () => {
			const app = appKey.value.trim(), secret = secretKey.value.trim();
			if (!app || !secret) { throw new Error('请完整填写 AppKey 和 SecretKey。'); }
			try { await api.configureApp(app, secret); }
			finally { appKey.value = ''; secretKey.value = ''; }
		});
		const saveDirectory = button(directoryRow, '保存应用目录', async () => {
			const folder = directory.value.trim();
			if (!folder) { throw new Error('请填写百度开放平台登记的应用目录名。'); }
			await api.configureApp('', '', folder);
			directory.value = '';
		});
		directory.disabled = saveDirectory.disabled = true;
		button(credentialActions, '清除本机应用凭据', async () => {
			if (window.confirm('清除本机 AppKey、SecretKey 和登录令牌，并停止自动备份？')) {
				await api.forgetApp(); appKey.value = ''; secretKey.value = ''; directory.value = ''; clearHistory();
			}
		});
		const login = async (mode: 'device' | 'directory' | 'standard') => {
			const device = mode === 'device';
			if (mode === 'standard' && !window.confirm('标准授权可能允许访问应用目录以外的网盘文件。SideX 仅使用备份目录。是否继续？')) { return; }
			const dialog = document.createElement('dialog');
			const heading = document.createElement('h2'); heading.textContent = '登录百度网盘';
			const instructions = document.createElement('p');
			instructions.textContent = device
				? `打开百度授权页，输入下方设备码并确认授权。设备码授权可能允许访问应用目录之外的文件，SideX 仅使用 /apps/${appName} 下的备份目录。`
				: `请在这台电脑的浏览器中登录百度网盘，授权访问 /apps/${appName}，然后返回 SideX。`;
			const message = document.createElement('p'); message.setAttribute('role', 'status'); message.textContent = '正在准备授权…';
			const open = makeButton(device ? '打开百度授权页' : '重新打开百度登录页', true);
			open.disabled = true;
			const check = makeButton('已授权，检查连接');
			check.disabled = true;
			const cancel = makeButton('取消登录');
			dialog.setAttribute('aria-label', heading.textContent);
			dialog.append(heading, instructions, message);
			const actions = row(dialog);
			actions.appendChild(open);
			if (device) { actions.appendChild(check); }
			actions.appendChild(cancel);
			container.appendChild(dialog);
			let cancelled = false; let id: string | undefined; let completed = false;
			let wake: (() => void) | undefined;
			const checkNow = () => wake?.();
			check.onclick = checkNow;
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
					const copy = makeButton('复制设备码');
					copy.onclick = async () => {
						try { await navigator.clipboard.writeText(code.textContent!); copy.textContent = '已复制'; }
						catch { message.textContent = '请选中设备码手动复制。'; }
					};
					const deviceCode = document.createElement('div');
					deviceCode.className = 'backup-device-code';
					deviceCode.append(code, copy);
					message.before(deviceCode);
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
				// Wake suspended webview timers on return. Native polling enforces expiry and rate limits.
				if (device) { window.addEventListener('focus', checkNow); }
				let delay = a.retryAfterMs;
				while (!cancelled && !this.disposed) {
					check.disabled = false;
					await new Promise<void>(resolve => {
						const timer = setTimeout(resolve, typeof delay === 'number' ? Math.max(1000, delay) : 3000);
						wake = () => { clearTimeout(timer); resolve(); };
					});
					if (cancelled || this.disposed) { return; }
					wake = undefined;
					check.disabled = true;
					const result = await api.pollAuth(id);
					if (result.linked === true) { completed = true; return; }
					if (result.state !== 'pending') { throw new Error('授权未完成，请重新登录'); }
					if (result.verifying === true) {
						message.textContent = '已收到百度授权，正在验证账号。网络恢复后会自动重试，无需再次授权。';
						open.hidden = true;
						dialog.querySelector('.backup-device-code')?.remove();
						instructions.hidden = true;
					}
					delay = result.retryAfterMs;
				}
			} finally {
				window.removeEventListener('focus', checkNow);
				if (!completed && id) { await api.cancelAuth(id).catch(() => {}); }
				if (dialog.open) { dialog.close(); } dialog.remove(); this.cancelLogin = undefined;
			}
		};
		button(fileLogin, '选择配置文件登录', async () => {
			if (status.dataset.linked === 'true' && !window.confirm('使用所选文件重新登录？切换应用或账号后需要重新开启自动备份。')) { return; }
			const password = filePassword.value;
			filePassword.value = '';
			const result = await api.importLogin(password);
			if (this.disposed || result.cancelled) { return; }
			appKey.value = ''; secretKey.value = ''; directory.value = ''; clearHistory();
			if (result.linked !== true) {
				await refresh();
				await login('device');
			}
		});
		const signInButton = button(sessionActions, '登录百度网盘', () => login('device'), 'login', true);
		const alternatives = document.createElement('details');
		const summary = document.createElement('summary');
		summary.textContent = '其他登录方式（需要配置回调地址）';
		const hint = document.createElement('p');
		hint.textContent = '如需将权限限定在应用目录，可选择目录授权。两种方式均需应用维护者配置本机回调。若出现 redirect_uri_mismatch，请使用上方的设备码登录。';
		alternatives.append(summary, hint);
		const methods = row(alternatives);
		button(methods, '使用目录授权登录', () => login('directory'), 'login');
		button(methods, '使用标准授权登录', () => login('standard'), 'login');
		signIn.appendChild(alternatives);
		button(passwordRow, '设置备份密码', async () => {
			if (!window.confirm('请妥善保存备份密码。更换密码后，旧备份仍需使用原密码才能恢复。')) { return; }
			const value = key.value; key.value = ''; await api.configureKey(value);
		}, 'configure');
		button(profileRow, '保存用户显示名称', async () => { await api.setProfileName(name.value); }, 'configure');
		const options = row(scope);
		function option(text: string) {
			const label = document.createElement('label');
			label.className = 'backup-option';
			const checkbox = document.createElement('input');
			checkbox.type = 'checkbox';
			label.append(checkbox, text);
			options.appendChild(label);
			return checkbox;
		}
		const includeSettings = option('全部 SideX 配置');
		const includeExtensions = option('所有扩展（含内置扩展）');
		const interval = document.createElement('input');
		interval.type = 'number'; interval.min = '1'; interval.max = '525600'; interval.step = '1';
		const retention = document.createElement('input');
		retention.type = 'text';
		retention.inputMode = 'numeric';
		retention.placeholder = '10';
		let savedRetention: number | undefined;
		const help = document.createElement('div');
		help.className = 'backup-hint';
		help.textContent = 'SideX 运行时定期检查，仅在内容变化后上传。配置包括设置、快捷键、代码片段、用户配置文件和自定义规则等。系统凭据库、登录文件和缓存不在配置范围内。';
		const folderHint = document.createElement('div');
		folderHint.className = 'backup-hint';
		folderHint.textContent = '文件夹增删立即生效。将递归备份普通文件，包括隐藏文件和 .env，跳过符号链接。请先检查是否包含敏感数据。恢复时另存到 SideX 数据目录下的 backup/recovered。';
		scope.appendChild(help);
		const frequency = row(scope, 'backup-row');
		field('自动备份检查间隔（分钟，1 至 525600）', interval, frequency);
		field('历史备份保留数量（0 至 1000）', retention, frequency);
		const scopeActions = row(frequency);
		const expiry = document.createElement('div');
		expiry.className = 'backup-hint';
		expiry.textContent = '默认保留最近 10 份，填 0 不限数量。下次备份时按本机、网盘账号和备份密码分别清理超额版本，只删除不再使用的分卷。旧版备份保留。';
		scope.appendChild(expiry);
		const folders = row(scope, 'backup-folders');
		const folderHeader = row(folders, 'backup-item');
		const folderTitle = document.createElement('strong');
		folderTitle.textContent = '指定文件夹';
		folderHeader.appendChild(folderTitle);
		folders.appendChild(folderHint);
		const folderList = row(folders, 'backup-list');
		const updateFolders = attachSettingsList(folderTitle, folderList, '搜索文件夹');
		const refreshOptions = async (foldersOnly = false) => {
			const options = await api.options();
			if (this.disposed) { return; }
			if (!foldersOnly) {
				includeSettings.checked = options.settings;
				includeExtensions.checked = options.extensions;
				interval.value = String(options.intervalMinutes);
				savedRetention = options.retentionCount;
				retention.value = String(savedRetention ?? 10);
			}
			if (options.legacy) { scopeResult.textContent = '当前仍仅备份基础配置。请先保存新范围，再添加文件夹。'; }
			addFolder.disabled = !!options.legacy;
			folderList.replaceChildren();
			for (const [index, path] of options.folders.entries()) {
				const item = row(folderList, 'backup-item');
				const name = document.createElement('span');
				name.textContent = path;
				item.dataset.searchText = path;
				item.appendChild(name);
				button(item, '移除', async () => {
					await api.removeFolder(index);
					await refreshOptions(true);
					scopeResult.textContent = '已从备份范围移除文件夹，原文件保留。';
				});
			}
			updateFolders();
		};
		button(scopeActions, '保存范围和频率', async () => {
			const minutes = interval.valueAsNumber;
			if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525600) {
				scopeResult.textContent = '请输入 1 至 525600 之间的整数分钟数。';
				interval.focus();
				return;
			}
			const count = Number(retention.value);
			if (!/^[0-9]+$/.test(retention.value) || count > 1000) {
				scopeResult.textContent = '请输入 0 至 1000 之间的整数，0 表示不限数量。';
				retention.focus();
				return;
			}
			await api.setOptions(includeSettings.checked, includeExtensions.checked, minutes, savedRetention === undefined && count === 10 ? undefined : count);
			scopeResult.textContent = `已保存备份范围，每 ${minutes} 分钟检查一次。${count ? `保留最近 ${count} 份。` : '保留全部历史版本。'}`;
			await refreshOptions();
		});
		const addFolder = button(folderHeader, '添加文件夹', async () => {
			if (await api.addFolder()) {
				await refreshOptions(true);
				scopeResult.textContent = '已添加文件夹。';
			}
		});
		addFolder.disabled = true;
		scope.appendChild(scopeResult);
		void refreshOptions().catch(() => { scopeResult.textContent = '无法读取备份范围。'; });
		button(cloudActions, '开启自动备份', () => api.setEnabled(true), 'upload');
		button(cloudActions, '关闭自动备份', () => api.setEnabled(false), 'linked');
		button(cloudActions, '立即备份', async () => {
			const result = await api.runNow();
			feedback.textContent = result.state === 'success' ? `备份已加密上传至${providers[active].label}。` : result.state === 'unchanged' ? '备份内容没有变化，无需重复上传。' : result.state === 'waiting' ? '备份等待重试或调度，请稍后查看。' : '本次未上传备份。';
			if (typeof result.uploadedVolumes === 'number' && result.state === 'success') {
				feedback.textContent += ` 新增 ${result.uploadedVolumes} 个分卷，复用 ${Math.ceil(Number(result.reusedBytes) / 1024)} KiB。`;
			}
			if (result.removedVersions || result.removedVolumes) {
				feedback.textContent += ` 已清理 ${result.removedVersions} 份历史备份、${result.removedVolumes} 个分卷。`;
			}
			if (result.cleanupPending) {
				feedback.textContent += ' 历史备份清理未完成，下次备份时重试。';
			}
			feedback.textContent += skippedNotice(result.excluded);
		}, 'upload', true);
		button(scopeActions, '查看备份范围', async () => {
			const coverage = await api.coverage();
			const labels: Record<string, string> = { profile: '显示名称', settings: '配置', keybindings: '快捷键', snippets: '代码片段', extensions: '扩展', folders: '指定文件夹' };
			scopeResult.textContent = coverage.categories.filter(c => Object.hasOwn(labels, String(c.id))).map(c => `${labels[String(c.id)]} ${c.count} 项（${Math.ceil(Number(c.bytes) / 1024)} KiB）`).join(' · ') || '未发现可备份配置。';
			scopeResult.textContent += skippedNotice(coverage.excluded);
		}, 'configure');
		// Other actions refresh after completion. A refresh itself must run exactly once.
		const refreshButton = makeButton('刷新状态');
		const unlockButton = makeButton('解锁备份凭据', true);
		unlockButton.hidden = true;
		sessionActions.append(refreshButton, unlockButton);
		const refreshStatus = async (unlock = false) => {
			if (pending || this.disposed) { return; }
			pending = refreshButton.disabled = unlockButton.disabled = true;
			status.textContent = unlock ? '请在系统凭据库中确认授权…' : '正在刷新备份状态…';
			try {
				await refresh(unlock);
			} catch (e) {
				if (!this.disposed) {
					status.textContent = typeof e === 'string' ? e : e instanceof Error ? e.message : '无法读取备份状态，请重试。';
				}
			} finally {
				pending = refreshButton.disabled = unlockButton.disabled = false;
			}
		};
		refreshButton.onclick = () => refreshStatus();
		unlockButton.onclick = () => refreshStatus(true);
		button(sessionActions, '退出登录', async () => { if (window.confirm('解除连接并停止自动备份？云端已有备份不会被删除。')) { await api.disconnect(); key.value = password.value = ''; clearHistory(); } }, 'linked');
		cloud.appendChild(feedback);
		const history = document.createElement('div');
		const historyTitle = document.createElement('strong');
		historyTitle.textContent = '历史备份';
		history.appendChild(historyTitle);
		history.hidden = true;
		cloud.appendChild(history);
		const list = row(history, 'backup-list');
		const updateHistory = attachSettingsList(historyTitle, list, '搜索已加载的备份');
		let cursor: string | undefined;
		const clearHistory = () => {
			cursor = undefined;
			history.hidden = true;
			list.replaceChildren();
			updateHistory();
		};
		const loadPage = async (next: boolean) => {
			if (next && !cursor) { return; }
			const result = await api.list(next ? cursor : undefined);
			cursor = result.cursor;
			if (!next) { list.replaceChildren(); }
			if (!next && result.items.length === 0 && !cursor) { list.textContent = '没有云端备份。'; }
			for (const item of result.items) {
				const entry = row(list, 'backup-item');
				const summary = document.createElement('span');
				summary.textContent = `${item.createdAtMs ? new Date(Number(item.createdAtMs)).toLocaleString() : item.snapshotId} · 备份入口文件 ${Math.ceil(Number(item.size) / 1024)} KiB `;
				const restore = makeButton('恢复');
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
				entry.dataset.searchText = `${item.snapshotId} ${summary.textContent}`;
				entry.append(summary, restore);
			}
			updateHistory();
			history.hidden = false;
		};
		button(cloudActions, '查看历史备份', () => loadPage(false), 'history');
		button(cloudActions, '下一页备份', () => loadPage(true), 'history');
		void refreshStatus();
	}
	dispose(): void { this.disposed = true; this.cancelLogin?.(); }
}
