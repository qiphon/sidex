import { modulePathAt } from '../../../../editor/common/core/modulePathAt.js';

export function relativeModuleAt(line: string, column: number): string | undefined {
	const path = modulePathAt(line, column)?.word;
	return path && /^\.{1,2}\//.test(path) ? path : undefined;
}
