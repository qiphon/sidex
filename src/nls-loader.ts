type Translations = Record<string, string>;

const sidexTranslations: Record<string, Translations> = {
	'zh-cn': {
		'remote.pick.placeholder': '选择一个选项来打开远程窗口',
		'remote.pick.connectToTunnel': '连接到隧道…',
		'remote.pick.tunnelsProvider': '远程隧道',
		'remote.pick.connectToHost': '连接到主机…',
		'remote.pick.sshProvider': '远程 SSH',
		'remote.pick.wsl': '连接到 WSL…',
		'remote.pick.wslProvider': '远程 WSL',
		'remote.pick.container': '在容器中打开文件夹…',
		'remote.pick.containerProvider': '开发容器',
		'remote.pick.codespace': '连接到 Codespace…',
		'remote.pick.codespaceProvider': 'GitHub Codespaces',
		'remote.codespace.tokenPrompt': '具有 codespace 范围的 GitHub 个人访问令牌',
		'remote.codespace.none': '未找到此帐户的 Codespace。',
		'remote.codespace.pick': '选择一个 Codespace',
		'remote.codespace.connected': '已连接到 Codespace: {0}',
		'remote.codespace.failed': 'Codespace 连接失败: {0}',
		'explorerViewlet.cloneRepository': '你可以在本地克隆一个仓库。\n{0}',
		remoteExplorer: '远程资源管理器',
		remoteExplorerViewIcon: '远程资源管理器视图图标。',
		'sidex.remote.refresh': '刷新远程资源管理器',
		'sidex.remote.openExplorer': '远程资源管理器',
		'remote.signInMicrosoft': '使用 Microsoft 登录',
		'remote.signInGitHub': '使用 GitHub 登录',
		'remote.ssh.noHosts': '未在 ~/.ssh/config 中找到 SSH 目标',
		'remote.ssh.empty': '~/.ssh/config 中没有 SSH 目标 — 在下方添加',
		'remote.codespaces.empty': '未找到 Codespace',
		'remote.containers.noContainers': '未找到运行中的容器',
		'remote.section.tunnels': '隧道',
		'remote.section.ssh': 'SSH',
		'remote.section.codespaces': 'GitHub Codespaces',
		'remote.section.containers': '开发容器',
		'remote.signIn': '登录',
		'remote.connect': '连接',
		'remote.tunnels': '隧道',
		'remote.ssh': 'SSH',
		'remote.codespaces': 'GitHub Codespaces',
		'remote.containers': '开发容器',
		'remote.wsl': 'WSL 目标',
		'remote.codespaces.signIn': '使用 GitHub 登录以查看你的 Codespace'
	},
	ja: {
		'remote.pick.placeholder': 'リモートウィンドウを開くオプションを選択',
		'remote.pick.connectToTunnel': 'トンネルに接続…',
		'remote.pick.connectToHost': 'ホストに接続…',
		'remote.pick.wsl': 'WSL に接続…',
		'remote.pick.container': 'コンテナーでフォルダーを開く…',
		'remote.pick.codespace': 'Codespace に接続…',
		remoteExplorer: 'リモート エクスプローラー'
	},
	ko: {
		'remote.pick.placeholder': '원격 창을 여는 옵션 선택',
		'remote.pick.connectToTunnel': '터널에 연결…',
		'remote.pick.connectToHost': '호스트에 연결…',
		'remote.pick.wsl': 'WSL에 연결…',
		'remote.pick.container': '컨테이너에서 폴더 열기…',
		'remote.pick.codespace': 'Codespace에 연결…',
		remoteExplorer: '원격 탐색기'
	}
};

export type NlsEntry = { key: string; msg: string };

const cacheKey = 'sidex.nls.cachedPack';
type Pack = { locale: string; extensionId: string };
let pendingRefresh: Pack | undefined;

function packKey({ locale, extensionId }: Pack): string {
	return JSON.stringify([(globalThis as any)._VSCODE_PRODUCT_JSON?.commit, locale, extensionId]);
}

function cachedPack(pack: Pack): Translations | undefined {
	try {
		const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
		if (cached?.key === packKey(pack) && cached.translations && typeof cached.translations === 'object') {
			if (Date.now() - cached.savedAt > 86400000) {
				pendingRefresh = pack;
			}
			return cached.translations;
		}
	} catch { /* A corrupt or inaccessible cache is a miss. */ }
	return undefined;
}

// Never replace the live translation table after modules have evaluated localize().
async function cacheGalleryPack(pack: Pack): Promise<void> {
	const translations = await loadFromGallery(pack.extensionId);
	if (!translations || localStorage.getItem('vscode.nls.locale') !== pack.locale ||
		localStorage.getItem('vscode.nls.languagePackExtensionId') !== pack.extensionId) {
		return;
	}
	try {
		localStorage.setItem(cacheKey, JSON.stringify({ key: packKey(pack), savedAt: Date.now(), translations }));
	} catch { /* Storage may be full. Keep the old entry. */ }
}

// The user explicitly chose a display language. Prime the cache before reloading.
export async function prepareLanguagePack(locale: string, extensionId: string): Promise<void> {
	const pack = { locale, extensionId };
	if (!locale.toLowerCase().startsWith('en') && !cachedPack(pack) && !await loadFromDisk(extensionId)) {
		await cacheGalleryPack(pack);
	}
}

export async function refreshLanguagePack(): Promise<void> {
	const pack = pendingRefresh;
	pendingRefresh = undefined;
	if (pack) {
		await cacheGalleryPack(pack);
	}
}

export async function loadNlsMessages(): Promise<NlsEntry[] | undefined> {
	pendingRefresh = undefined;
	const locale = localStorage.getItem('vscode.nls.locale');
	if (!locale || locale.toLowerCase().startsWith('en')) {
		return;
	}

	const configured = localStorage.getItem('vscode.nls.languagePackExtensionId');
	const extensionId = configured || localeToPackName[locale.toLowerCase()];
	if (!extensionId) {
		return;
	}

	try {
		const pack = { locale, extensionId };
		const local = await loadFromDisk(extensionId);
		if (!configured && local) {
			localStorage.setItem('vscode.nls.languagePackExtensionId', extensionId);
		}
		const translations = local ?? (configured ? cachedPack(pack) : undefined);
		if (!translations) {
			if (configured) {
				pendingRefresh = pack;
			}
			return;
		}

		const extra = sidexTranslations[locale.toLowerCase()];
		for (const [key, value] of Object.entries(extra ?? {})) {
			translations[key] ??= value;
		}

		const indexRes = await fetch('/nls.messages.json');
		if (indexRes.ok && indexRes.headers.get('content-type')?.includes('json')) {
			const entries: NlsEntry[] = await indexRes.json();
			if (entries.length > 0) {
				(globalThis as any)._VSCODE_NLS_MESSAGES = entries.map(({ key, msg }) => translations[key] ?? msg);
				(globalThis as any)._VSCODE_NLS_LANGUAGE = locale;
				return entries;
			}
		}
		(globalThis as any)._VSCODE_NLS_TRANSLATIONS = translations;
		(globalThis as any)._VSCODE_NLS_LANGUAGE = locale;
	} catch (e) {
		console.warn('[SideX NLS] Failed to load translations:', e);
	}
}

async function loadFromDisk(extensionId: string): Promise<Translations | null> {
	try {
		const { invoke } = await import('@tauri-apps/api/core');
		const raw = await invoke<string | null>('read_language_pack', { extensionId });
		return raw ? parseBundle(raw) : null;
	} catch {
		return null;
	}
}

async function loadFromGallery(extensionId: string): Promise<Translations | null> {
	if (!/^[\w-]+\.[\w-]+$/.test(extensionId)) {
		return null;
	}
	const [publisher, name] = extensionId.split('.');
	const primary = `https://marketplace.siden.ai/api/gallery/publishers/${publisher}/vsextensions/${name}`;
	const fallback = `https://open-vsx.org/api/${publisher}/${name}`;
	for (const base of [primary, fallback]) {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 4000);
		try {
			const { signal } = controller;
			const meta = await fetch(base === primary ? base + '/latest/vspackage' : base + '/latest', { signal });
			if (!meta.ok) { continue; }
			const version = (await meta.json())?.version;
			if (!version) { continue; }
			const root = base === primary
				? `${primary}/${version}/vspackage`
				: `https://open-vsx.org/vscode/unpkg/${publisher}/${name}/${version}`;
			const response = await fetch(root + '/extension/translations/main.i18n.json', { signal });
			if (response.ok) {
				const translations = parseBundle(await response.text());
				if (translations) { return translations; }
			}
		} catch { /* Try the next gallery on network errors and timeouts. */ }
		finally { clearTimeout(timeout); }
	}
	return null;
}

function parseBundle(raw: string): Translations | null {
	try {
		const bundles = JSON.parse(raw)?.contents;
		if (!bundles) {
			return null;
		}
		const messages: Translations = {};
		for (const bundle of Object.values(bundles)) {
			Object.assign(messages, bundle);
		}
		return messages;
	} catch {
		return null;
	}
}

const localeToPackName: Record<string, string> = {
	'zh-cn': 'MS-CEINTL.vscode-language-pack-zh-hans',
	'zh-tw': 'MS-CEINTL.vscode-language-pack-zh-hant',
	ja: 'MS-CEINTL.vscode-language-pack-ja',
	ko: 'MS-CEINTL.vscode-language-pack-ko',
	de: 'MS-CEINTL.vscode-language-pack-de',
	fr: 'MS-CEINTL.vscode-language-pack-fr',
	es: 'MS-CEINTL.vscode-language-pack-es',
	it: 'MS-CEINTL.vscode-language-pack-it',
	'pt-br': 'MS-CEINTL.vscode-language-pack-pt-BR',
	ru: 'MS-CEINTL.vscode-language-pack-ru',
	tr: 'MS-CEINTL.vscode-language-pack-tr',
	pl: 'MS-CEINTL.vscode-language-pack-pl',
	cs: 'MS-CEINTL.vscode-language-pack-cs',
	hu: 'MS-CEINTL.vscode-language-pack-hu'
};
