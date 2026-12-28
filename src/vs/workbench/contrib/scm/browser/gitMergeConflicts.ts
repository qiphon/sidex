import { Range } from '../../../../editor/common/core/range.js';

export type MergeChoice = 'current' | 'incoming' | 'both';

export interface GitConflict {
	start: number;
	base?: number;
	divider: number;
	end: number;
}

// Zero-based line indices. Git can vary the marker width via .gitattributes.
export function scanConflicts(lines: readonly string[]): { conflicts: GitConflict[]; hasMarkers: boolean } {
	const conflicts: GitConflict[] = [];
	let block: GitConflict | undefined;
	let width = 0;
	let hasMarkers = false;
	const malformed = { conflicts: [], hasMarkers: true };
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const marker = /^(<{7,}|>{7,}|\|{7,}|={7,})(?:\s|$)/.exec(line)?.[1];
		if (!marker) {
			continue;
		}
		if (!block) {
			if (marker.startsWith('>') || marker.startsWith('|')) {
				return malformed;
			}
			if (marker.startsWith('<')) {
				hasMarkers = true;
				width = marker.length;
				block = { start: i, divider: -1, end: -1 };
			}
			continue;
		}
		if (marker.length !== width) {
			continue;
		}
		if (marker.startsWith('|') && block.base === undefined && block.divider === -1) {
			block.base = i;
		} else if (marker.startsWith('=') && marker === line.trimEnd() && block.divider === -1) {
			block.divider = i;
		} else if (marker.startsWith('>') && block.divider !== -1) {
			block.end = i;
			conflicts.push(block);
			block = undefined;
		} else {
			// Don't offer a replacement that could swallow a nested or partial block.
			return malformed;
		}
	}
	return block ? malformed : { conflicts, hasMarkers };
}

export function conflictEdit(lines: readonly string[], block: GitConflict, choice: MergeChoice, eol: string) {
	const current = choice === 'incoming' ? [] : lines.slice(block.start + 1, block.base ?? block.divider);
	const incoming = choice === 'current' ? [] : lines.slice(block.divider + 1, block.end);
	const selected = current.concat(incoming);
	const last = block.end === lines.length - 1;
	const range = last
		? new Range(block.start + 1, 1, block.end + 1, lines[block.end].length + 1)
		: new Range(block.start + 1, 1, block.end + 2, 1);
	return { range, text: selected.join(eol) + (!last && selected.length ? eol : '') };
}
