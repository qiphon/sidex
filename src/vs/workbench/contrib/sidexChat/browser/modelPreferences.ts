export type ModelInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

// Older settings panels JSON-encoded values before passing them to the native JSON store.
function decode(raw: unknown): unknown {
	if (typeof raw !== 'string') { return raw; }
	try { return JSON.parse(raw); } catch { return raw; }
}

export async function readModelPreferences(invoke?: ModelInvoke | null) {
	const read = async (section: string) => {
		try { return await invoke?.('settings_get', { section }); } catch { return undefined; }
	};
	const [registry, selection, flat, legacy] = await Promise.all([
		read('sidex.models.custom'), read('sidex.models.enabled'), read('sidex.general.defaultModel'), read('sidex.general'),
	]);
	const names = new Map<string, string>();
	const entries = decode(registry);
	if (Array.isArray(entries)) {
		for (const entry of entries) {
			const id = typeof entry === 'string' ? entry : entry?.id;
			if (typeof id === 'string' && id) {
				names.set(id, typeof entry?.name === 'string' && entry.name ? entry.name : id);
			}
		}
	}

	// An absent filter permits live discovery in chat. An explicit [] means Disable All.
	const ids = decode(selection);
	const enabled = Array.isArray(ids)
		? [...new Set(ids.filter((id): id is string => typeof id === 'string' && !!id))]
		: undefined;
	const general = decode(legacy) as Record<string, unknown> | null;
	const saved = typeof flat === 'string' && flat.startsWith('"') ? decode(flat) : flat ?? general?.defaultModel;
	const defaultId = typeof saved === 'string' && enabled?.includes(saved) ? saved : enabled?.[0];
	return { names, enabled, defaultId, general };
}
