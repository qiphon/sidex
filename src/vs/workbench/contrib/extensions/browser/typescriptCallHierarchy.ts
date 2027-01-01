/*---------------------------------------------------------------------------------------------
 * SideX desktop TypeScript call hierarchy, using the existing tsserver session.
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { Range } from '../../../../editor/common/core/range.js';
import { SymbolKind } from '../../../../editor/common/languages.js';
import type { LanguageSelector } from '../../../../editor/common/languageSelector.js';
import type { ITextModel } from '../../../../editor/common/model.js';
import { CallHierarchyProviderRegistry, type CallHierarchyItem } from '../../callHierarchy/common/callHierarchy.js';

type Location = { line: number; offset: number };
type Span = { start: Location; end: Location };
type Item = { name: string; kind: string; file: string; span: Span; selectionSpan: Span; containerName?: string };
type Incoming = { from: Item; fromSpans: Span[] };
type Outgoing = { to: Item; fromSpans: Span[] };
type Query = (model: ITextModel, token: CancellationToken, params: Record<string, unknown>) => Promise<Item | Item[] | Incoming[] | Outgoing[] | null>;

function range({ start, end }: Span): Range {
	// Both tsserver protocol locations and editor positions are one-based UTF-16.
	return new Range(start.line, start.offset, end.line, end.offset);
}

function convert(item: Item, session: string): CallHierarchyItem {
	const kinds: Record<string, SymbolKind> = {
		class: SymbolKind.Class, method: SymbolKind.Method, constructor: SymbolKind.Constructor,
		module: SymbolKind.Module, script: SymbolKind.File, getter: SymbolKind.Property, setter: SymbolKind.Property
	};
	const selectionRange = range(item.selectionSpan);
	return {
		_sessionId: session, _itemId: JSON.stringify([item.file, item.selectionSpan.start]),
		name: item.name, kind: kinds[item.kind] ?? SymbolKind.Function,
		detail: item.containerName, uri: URI.file(item.file), range: range(item.span), selectionRange
	};
}

export function registerTypescriptCallHierarchy(selector: LanguageSelector, query: Query) {
	const sessions = new Map<string, { model: ITextModel; version: number }>();
	async function expand(item: CallHierarchyItem, direction: 'incoming' | 'outgoing', token: CancellationToken) {
		const session = sessions.get(item._sessionId);
		if (!session || session.model.isDisposed() || session.model.getVersionId() !== session.version || token.isCancellationRequested) { return []; }
		const result = await query(session.model, token, {
			direction, targetUri: item.uri.toString(), line: item.selectionRange.startLineNumber, offset: item.selectionRange.startColumn
		});
		return Array.isArray(result) && !token.isCancellationRequested && sessions.has(item._sessionId) ? result : [];
	}
	return CallHierarchyProviderRegistry.register(selector, {
		async prepareCallHierarchy(model, position, token) {
			const version = model.getVersionId();
			const result = await query(model, token, {
				direction: 'prepare', targetUri: model.uri.toString(), line: position.lineNumber, offset: position.column
			});
			if (!result || token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId()) { return undefined; }
			const id = generateUuid();
			const items = Array.isArray(result) ? result : [result];
			const roots = items.flatMap(item => 'file' in item ? [convert(item, id)] : []);
			if (!roots.length) { return undefined; }
			sessions.set(id, { model, version });
			return { roots, dispose() { sessions.delete(id); } };
		},
		async provideIncomingCalls(item, token) {
			const calls = await expand(item, 'incoming', token);
			return calls.flatMap(call => 'from' in call ? [{ from: convert(call.from, item._sessionId), fromRanges: call.fromSpans.map(range) }] : []);
		},
		async provideOutgoingCalls(item, token) {
			const calls = await expand(item, 'outgoing', token);
			return calls.flatMap(call => 'to' in call ? [{ to: convert(call.to, item._sessionId), fromRanges: call.fromSpans.map(range) }] : []);
		}
	});
}
