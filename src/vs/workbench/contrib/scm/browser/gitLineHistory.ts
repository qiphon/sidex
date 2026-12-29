import { createCommandUri, MarkdownString } from '../../../../base/common/htmlContent.js';
import { URI } from '../../../../base/common/uri.js';
import { CursorColumns } from '../../../../editor/common/core/cursorColumns.js';

export type RunGit = (args: string[]) => Promise<string | undefined>;

interface LineBlame {
	hash: string;
	author: string;
	email: string;
	time: number;
	subject: string;
}

export async function readLineBlame(run: RunGit, file: string, line: number, text: string): Promise<LineBlame | undefined> {
	const output = await run(['blame', '--line-porcelain', '-L', `${line},${line}`, '--', file]);
	const hash = output?.match(/^([0-9a-f]{40}(?:[0-9a-f]{24})?) /)?.[1];
	// Git uses a zero object ID for lines that have not been committed yet.
	if (!output || !hash || /^0+$/.test(hash) || output.match(/^\t(.*)$/m)?.[1] !== text) {
		return undefined;
	}
	const author = output.match(/^author (.*)$/m)?.[1];
	const email = output.match(/^author-mail <(.*)>$/m)?.[1] ?? '';
	const time = Number(output.match(/^author-time (\d+)$/m)?.[1]) * 1000;
	const subject = output.match(/^summary (.*)$/m)?.[1] ?? '';
	return author && Number.isFinite(new Date(time).getTime()) ? { hash, author, email, time, subject } : undefined;
}

export const fileHistoryCommand = 'sidex.git.viewFileHistory';
export const lineHistoryCommand = 'sidex.git.viewLineHistory';

export function historyLinks(uri: URI, line: number): MarkdownString {
	return new MarkdownString('(history: ', { isTrusted: { enabledCommands: [fileHistoryCommand, lineHistoryCommand] } })
		.appendLink(createCommandUri(fileHistoryCommand, uri, line), 'file', 'View file history')
		.appendMarkdown(' || ')
		.appendLink(createCommandUri(lineHistoryCommand, uri, line), 'line', 'View line history')
		.appendMarkdown(')');
}

export function historyMarkdown(info: LineBlame, stats: string, target?: { uri: URI; line: number }): MarkdownString[] {
	const header = new MarkdownString().appendMarkdown(`\`${info.hash.slice(0, 9)}\`  *`)
		.appendText(info.author)
		.appendText(info.email ? ` <${info.email}>` : '')
		.appendText(` (${new Date(info.time).toLocaleDateString()})`)
		.appendMarkdown('*');
	if (target) {
		const links = historyLinks(target.uri, target.line);
		header.isTrusted = links.isTrusted;
		header.appendMarkdown('  ' + links.value);
	}
	header.appendMarkdown('\n\n### ').appendText(info.subject);

	// --numstat -z --no-renames emits two counts followed by an unquoted path.
	const rows = stats.split('\0').filter(Boolean);
	const files = rows.slice(0, 80).map(row => {
		const [added, deleted, ...path] = row.split('\t');
		const name = path.join('\\t').replaceAll('\n', '\\n').replaceAll('\r', '\\r');
		const width = CursorColumns.visibleColumnFromColumn(name, name.length + 1, 4);
		return { name, width, change: added === '-' ? 'binary' : `+${added} -${deleted}` };
	});
	if (!files.length) {
		return [header];
	}
	const width = Math.min(80, Math.max(...files.map(file => file.width)));
	const lines = files.map(file => `${file.name}${' '.repeat(Math.max(0, width - file.width))} | ${file.change}`);
	if (rows.length > files.length) {
		lines.push(`… (+${rows.length - files.length})`);
	}
	// Match GitHD's highlighting for the path and change-count columns.
	return [header, new MarkdownString('---\n\n*Committed Files*\n').appendCodeblock('typescript', lines.join('\n'))];
}
