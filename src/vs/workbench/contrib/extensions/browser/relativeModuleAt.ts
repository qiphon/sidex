// Columns from Monaco are one-based UTF-16 offsets.
export function relativeModuleAt(line: string, column: number): string | undefined {
	for (const match of line.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)(['"])(\.{1,2}\/[^'"\r\n]+)\1/g)) {
		const start = match.index! + match[0].length - match[2].length - 1;
		if (column - 1 >= start && column - 1 < start + match[2].length) {
			return match[2];
		}
	}
	return undefined;
}
