import type { ITextModel } from '../model.js';
import type { IPosition } from './position.js';
import type { IWordAtPosition } from './wordHelper.js';

// Monaco columns and JS string offsets both count UTF-16 code units.
export function modulePathAt(line: string, column: number, previousLine = ''): IWordAtPosition | undefined {
	const prefix = /(?:\bfrom|\bimport\s*\(?)\s*$/.test(previousLine) ? 'from ' : '';
	for (const match of (prefix + line).matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)(['"])([^'"\r\n]+)\1/g)) {
		const before = (prefix + line).slice(0, match.index).trim();
		// A from-clause can follow a multiline named import's closing brace.
		if (match[0].startsWith('from') && before && !before.endsWith('}') &&
			!/(?:^|;)\s*(?:import|export)\b/.test(before)) { continue; }
		if (before.startsWith('//') || before.startsWith('/*')) { continue; }
		const word = match[2];
		const startColumn = match.index! + match[0].length - word.length - prefix.length;
		const endColumn = startColumn + word.length;
		if (startColumn - 1 <= column && column <= endColumn) {
			return { word, startColumn, endColumn };
		}
	}
	return undefined;
}

export function modulePathAtPosition(model: ITextModel | null, position: IPosition): IWordAtPosition | undefined {
	if (!model || !['typescript', 'typescriptreact', 'javascript', 'javascriptreact'].includes(model.getLanguageId())) {
		return undefined;
	}
	return modulePathAt(model.getLineContent(position.lineNumber), position.column,
		position.lineNumber > 1 ? model.getLineContent(position.lineNumber - 1) : '');
}
