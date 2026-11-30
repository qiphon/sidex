type Entry = [string, unknown];
const oneOf = (values: string[]) => (v: unknown) => typeof v === 'string' && values.includes(v);
const portable: Record<string, (value: unknown) => boolean> = {
	'editor.fontSize': v => typeof v === 'number' && v >= 6 && v <= 100,
	'editor.tabSize': v => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 32,
	'editor.wordWrap': oneOf(['off', 'on', 'wordWrapColumn', 'bounded']),
	'editor.lineNumbers': oneOf(['off', 'on', 'relative', 'interval']),
	'editor.insertSpaces': v => typeof v === 'boolean',
	'editor.formatOnSave': v => typeof v === 'boolean',
	'editor.minimap.enabled': v => typeof v === 'boolean',
	'workbench.colorTheme': v => typeof v === 'string' && v.length <= 256,
	'files.autoSave': oneOf(['off', 'afterDelay', 'onFocusChange', 'onWindowChange']),
};
export function planImport(data: unknown): { entries: Entry[]; skipped: number } {
	if (!data || typeof data !== 'object' || Array.isArray(data)) { throw new Error('Expected a settings object'); }
	const all = Object.entries(data);
	const entries = all.filter(([key, value]) => Object.hasOwn(portable, key) && portable[key](value));
	return { entries, skipped: all.length - entries.length };
}
export async function applyImport(entries: Entry[], read: (key: string) => unknown, write: (key: string, value: unknown) => Promise<void>, rollbackError: (key: string) => void = () => {}): Promise<void> {
	const previous = entries.map(([key]) => [key, read(key)] as const);
	const applied: string[] = [];
	try {
		for (const [key, value] of entries) {
			await write(key, value);
			applied.push(key);
		}
	} catch (error) {
		for (const [key, value] of previous.reverse()) {
			if (applied.includes(key)) {
				try { await write(key, value); }
				catch { rollbackError(key); }
			}
		}
		throw error;
	}
}
