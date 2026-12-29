import type { IRange } from '../../../../../editor/common/core/range.js';

export interface DiffComment {
	readonly path: string;
	readonly line: number;
	readonly side: 'original' | 'modified';
	readonly code: string;
	readonly body: string;
	readonly excerpt: boolean;
}

export interface CodeComment {
	readonly path: string;
	readonly start: number;
	readonly end: number;
	readonly side?: 'original' | 'modified';
	readonly code: string;
	readonly body: string;
	readonly stale?: boolean;
	readonly excerpt?: boolean;
}

// Monaco selections are half-open. A selection ending at column one excludes that line.
export function commentRange(selection: IRange | null, line: number, maxColumn: (line: number) => number): IRange {
	if (selection) {
		const { startLineNumber, startColumn, endLineNumber, endColumn } = selection;
		const trimLast = endLineNumber > startLineNumber && endColumn === 1;
		const last = trimLast ? endLineNumber - 1 : endLineNumber;
		if (line >= startLineNumber && line <= last && (startLineNumber !== endLineNumber || startColumn !== endColumn)) {
			return { startLineNumber, startColumn, endLineNumber: last, endColumn: trimLast ? maxColumn(last) : endColumn };
		}
	}
	return { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: maxColumn(line) };
}

export function commentLocation(comment: CodeComment): string {
	const range = comment.start === comment.end ? String(comment.start) : comment.start + '-' + comment.end;
	if (comment.excerpt) { return comment.path + ' (' + comment.side + ' excerpt, line ' + range + ')'; }
	return comment.path + ':' + range + (comment.side ? ' (' + comment.side + ')' : '');
}

export function formatCodeComments(comments: readonly CodeComment[]): string {
	// Use the same hidden context boundary as mentions. Keep arbitrary source text
	// out of the Markdown renderer, including literal closing tags in source files.
	const items = comments.map((comment, index) => {
		const code = JSON.stringify({ code: comment.code }).replace(/</g, '\\u003c');
		const note = comment.stale ? ' [code changed since this comment; original snippet attached]' : '';
		return (index + 1) + '. ' + commentLocation(comment) + note + '\n\n' + comment.body +
			'\n\n<context source="code-comment-' + (index + 1) + '">\n' + code + '\n</context>';
	});
	return '**Code comments (' + comments.length + ')**\n\n' + items.join('\n\n');
}
