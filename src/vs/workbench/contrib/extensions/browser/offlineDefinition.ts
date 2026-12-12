import { parse } from '../../../../base/common/json.js';
import { dirname, joinPath, isEqualOrParent } from '../../../../base/common/resources.js';
import type { URI } from '../../../../base/common/uri.js';

export function importedBinding(text: string, name: string) {
	for (const match of text.matchAll(/^\s*import\s+(?:type\s+)?(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*['"]([^'"\r\n]+)['"]/gm)) {
		const specifier = match[3];
		if (match[1] === name) { return { specifier, symbol: 'default' }; }
		for (const item of match[2]?.split(',') ?? []) {
			const [symbol, alias] = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/);
			if ((alias ?? symbol) === name && /^[\w$]+$/.test(symbol)) { return { specifier, symbol }; }
		}
	}
	return undefined;
}

export async function offlineModule(file: URI, root: URI | undefined, name: string,
	read: (uri: URI) => Promise<string | undefined>, exists: (uri: URI) => Promise<boolean>, active: () => boolean): Promise<URI | undefined> {
	const bases: URI[] = [];
	if (/^\.{1,2}\//.test(name)) {
		bases.push(joinPath(dirname(file), name));
	} else if (root && !name.startsWith('/') && !name.includes(':')) {
		for (let dir = dirname(file); active() && isEqualOrParent(dir, root); dir = dirname(dir)) {
			const raw = await read(joinPath(dir, 'tsconfig.json')) ?? await read(joinPath(dir, 'jsconfig.json'));
			if (raw !== undefined) {
				const options = parse(raw)?.compilerOptions;
				const base = typeof options?.baseUrl === 'string' ? joinPath(dir, options.baseUrl) : dir;
				const paths = options?.paths ?? {};
				for (const key of Object.keys(paths).sort((a, b) => b.length - a.length)) {
					const [prefix, suffix] = key.split('*');
					if (suffix === undefined ? key !== name : !name.startsWith(prefix) || !name.endsWith(suffix)) { continue; }
					if (!Array.isArray(paths[key])) { continue; }
					for (const value of paths[key]) {
						if (typeof value === 'string') { bases.push(joinPath(base, value.replace('*', name.slice(prefix.length, name.length - (suffix?.length ?? 0))))); }
					}
					break;
				}
				if (options?.baseUrl) { bases.push(joinPath(base, name)); }
				break;
			}
			if (dir.path === root.path || dir.path === '/') { break; }
		}
	}
	for (const base of bases) {
		const paths = [base.path];
		if (/\.jsx?$/.test(base.path)) { paths.unshift(base.path.replace(/\.jsx?$/, '.ts'), base.path.replace(/\.jsx?$/, '.tsx')); }
		for (const prefix of ['', '/index']) {
			for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.vue', '.mts', '.cts', '.d.ts']) { paths.push(base.path + prefix + ext); }
		}
		for (const path of paths) {
			if (!active()) { return undefined; }
			const uri = base.with({ path });
			if (await exists(uri) && active()) { return uri; }
		}
	}
	return undefined;
}
