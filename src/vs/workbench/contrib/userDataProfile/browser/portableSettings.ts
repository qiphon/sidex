// Only share presentation and editing preferences. Never collect arbitrary extension or workspace settings.
export const portableKeys = [
	'editor.fontSize', 'editor.fontFamily', 'editor.lineHeight', 'editor.fontLigatures',
	'editor.tabSize', 'editor.insertSpaces', 'editor.wordWrap', 'editor.renderWhitespace',
	'editor.minimap.enabled', 'editor.stickyScroll.enabled', 'editor.bracketPairColorization.enabled',
	'editor.guides.bracketPairs', 'editor.lineNumbers', 'editor.cursorStyle', 'editor.cursorBlinking',
	'workbench.colorTheme', 'workbench.iconTheme', 'workbench.sideBar.location', 'window.zoomLevel',
	'terminal.integrated.fontSize', 'terminal.integrated.fontFamily'
];
export type PortableSettings = Record<string, string | boolean | number>;

export function readPortable(raw: string): PortableSettings {
	const value = JSON.parse(raw);
	const settings = value?.settings;
	if (value?.version !== 1 || !settings || typeof settings !== 'object' || Array.isArray(settings) ||
		Object.entries(settings).some(([key, v]) => !portableKeys.includes(key) ||
			!(typeof v === 'boolean' || (typeof v === 'string' && v.length <= 1024) || (typeof v === 'number' && Number.isFinite(v))))) {
		throw new Error('设置同步文件格式或字段无效，已停止合并');
	}
	return settings;
}

// Absence represents a deletion. Conflicts must be resolved before writing either side.
export function mergePortableSettings(base: PortableSettings, local: PortableSettings, remote: PortableSettings) {
	const merged: PortableSettings = {};
	const conflicts: string[] = [];
	for (const key of portableKeys) {
		if (local[key] !== remote[key] && local[key] !== base[key] && remote[key] !== base[key]) {
			conflicts.push(key);
			continue;
		}
		const next = local[key] === base[key] ? remote[key] : local[key];
		if (next !== undefined) { merged[key] = next; }
	}
	return { merged, conflicts };
}
