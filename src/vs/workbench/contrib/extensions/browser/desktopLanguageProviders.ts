/*---------------------------------------------------------------------------------------------
 * SideX desktop extension language providers.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { raceCancellation } from '../../../../base/common/async.js';
import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { WorkspaceSymbolProviderRegistry, type IWorkspaceSymbol } from '../../search/common/search.js';
import { registerTransferProvider } from './desktopTransferProviders.js';
import type { DocumentHighlight, IColor, InlineValue, SemanticTokensLegend, SignatureHelp } from '../../../../editor/common/languages.js';
import type { IDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import type { IPosition } from '../../../../editor/common/core/position.js';
import { Range, type IRange } from '../../../../editor/common/core/range.js';
import type { LanguageSelector } from '../../../../editor/common/languageSelector.js';
import { InlineCompletionTriggerKind, ProviderId, type InlineCompletion } from '../../../../editor/common/languages.js';
import type { ITextModel } from '../../../../editor/common/model.js';
import type { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { CallHierarchyProviderRegistry, type CallHierarchyItem } from '../../callHierarchy/common/callHierarchy.js';
import { TypeHierarchyProviderRegistry } from '../../typeHierarchy/common/typeHierarchy.js';

// Aggregate providers refresh together. Individually registered semantic
// token and inline value providers only receive their own invalidations.
export class LanguageProviderChanges extends Emitter<{ kind: string; providerId?: number }> {
	forProvider<T = void>(kind: string, providerId?: number, value?: T): Event<T> {
		return Event.map(Event.filter(this.event, e => e.kind === kind && (providerId === undefined || e.providerId === providerId)), () => value!);
	}
}

type ProviderKind = 'color' | 'inlineCompletion' | 'callHierarchy' | 'typeHierarchy' | 'linkedEditing' | 'workspaceSymbol' | 'inlineValues'
	| 'signatureHelp' | 'semanticTokens' | 'semanticTokensRange' | 'onTypeFormatting' | 'evaluatableExpression' | 'multiDocumentHighlight' | 'documentPaste' | 'documentDrop';
type Request = <T>(type: string, params: Record<string, unknown>) => Promise<T>;
type WirePosition = { line: number; character: number };
type WireRange = { start: WirePosition; end: WirePosition };
type WireItem = Omit<CallHierarchyItem, 'uri' | 'range' | 'selectionRange'> & { uri: string; range: WireRange; selectionRange: WireRange };
type WireCompletion = Omit<InlineCompletion, 'range'> & { range?: WireRange };
type Provider = {
	selector: unknown; providerId?: number; extensionId?: string; displayName?: string;
	metadata?: Record<string, unknown>; supportsPrepare?: boolean; supportsResolve?: boolean; triggerCharacters?: string[];
};

function toRange(range: IRange): WireRange {
	return {
		start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
		end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
	};
}

function reviveRange({ start, end }: WireRange): Range {
	return new Range(start.line + 1, start.character + 1, end.line + 1, end.character + 1);
}

function reviveItem(item: WireItem): CallHierarchyItem {
	return { ...item, uri: URI.parse(item.uri), range: reviveRange(item.range), selectionRange: reviveRange(item.selectionRange) };
}

function documentParams(model: ITextModel, position?: IPosition) {
	return {
		uri: model.uri.toString(),
		version: model.getVersionId(),
		position: position && { line: position.lineNumber - 1, character: position.column - 1 }
	};
}

export function registerDesktopLanguageProvider(kind: ProviderKind, provider: Provider, features: ILanguageFeaturesService, request: Request, changes?: LanguageProviderChanges): IDisposable {
	const selector = (provider.selector ?? '*') as LanguageSelector;
	const notify = (params: Record<string, unknown>) => {
		// Disposal can race with a worker restart or the closing of the window.
		void request('desktopLanguageFeature', params).catch(() => {});
	};

	async function invoke<T>(action: string, params: Record<string, unknown>, token: CancellationToken): Promise<T | undefined> {
		if (token.isCancellationRequested) { return undefined; }
		const requestId = generateUuid();
		const cancel = () => notify({ action: 'cancel', requestId });
		const listener = token.onCancellationRequested(cancel);
		try {
			return await raceCancellation(request<T>('desktopLanguageFeature', {
				action, kind, providerId: provider.providerId, requestId, ...params
			}), token);
		} catch (error) {
			cancel();
			throw error;
		} finally {
			listener.dispose();
		}
	}

	if (kind === 'documentDrop' || kind === 'documentPaste') {
		return registerTransferProvider(kind, selector, {
			...provider.metadata, id: provider.extensionId, supportsPrepare: provider.supportsPrepare, supportsResolve: provider.supportsResolve
		}, features, invoke);
	}
	if (kind === 'color') {
		type Edit = { range: WireRange; newText: string };
		type Presentation = { label: string; textEdit?: Edit; additionalTextEdits?: Edit[] };
		const toEdit = (edit: Edit) => ({ range: reviveRange(edit.range), text: edit.newText });
		return features.colorProvider.register(selector, {
			async provideDocumentColors(model, token) {
				const colors = await invoke<{ range: WireRange; color: IColor }[]>('provide', documentParams(model), token);
				return colors?.map(item => ({ range: reviveRange(item.range), color: item.color }));
			},
			async provideColorPresentations(model, { color, range }, token) {
				const choices = await invoke<Presentation[]>('present', { ...documentParams(model), color, range: toRange(range) }, token);
				return choices?.map(item => ({
					label: item.label, textEdit: item.textEdit && toEdit(item.textEdit),
					additionalTextEdits: item.additionalTextEdits?.map(toEdit)
				}));
			},
		});
	}
	if (kind === 'workspaceSymbol') {
		type SymbolDto = Omit<IWorkspaceSymbol, 'location'> & {
			location: { uri: string; range?: WireRange }; sessionId?: string; index: number;
		};
		const handles = new WeakMap<IWorkspaceSymbol, { sessionId: string; index: number }>();
		function symbol({ location, sessionId, index, ...fields }: SymbolDto): IWorkspaceSymbol {
			const item = { ...fields, location: { uri: URI.parse(location.uri), range: location.range ? reviveRange(location.range) : new Range(1, 1, 1, 1) } };
			if (sessionId) { handles.set(item, { sessionId, index }); }
			return item;
		}
		return WorkspaceSymbolProviderRegistry.register({
			async provideWorkspaceSymbols(query, token) {
				return (await invoke<SymbolDto[]>('provide', { query }, token))?.map(symbol);
			},
			async resolveWorkspaceSymbol(item, token) {
				const handle = handles.get(item);
				const resolved = handle && await invoke<SymbolDto>('resolve', handle, token);
				return resolved ? symbol(resolved) : item;
			}
		});
	}

	async function provide<T>(model: ITextModel, position: IPosition | undefined, token: CancellationToken, extra?: Record<string, unknown>) {
		const params = documentParams(model, position);
		const result = await invoke<T>('provide', { ...params, ...extra }, token);
		if (!token.isCancellationRequested && !model.isDisposed() && model.getVersionId() === params.version) { return result; }
		return undefined;
	}

	if (kind === 'signatureHelp') {
		return features.signatureHelpProvider.register(selector, {
			signatureHelpTriggerCharacters: provider.triggerCharacters ?? [],
			signatureHelpRetriggerCharacters: Array.isArray(provider.metadata?.retriggerCharacters) ? provider.metadata.retriggerCharacters : [],
			async provideSignatureHelp(model, position, token, context) {
				const result = await provide<SignatureHelp>(model, position, token, { context });
				if (!result?.signatures.length) { return undefined; }
				return { value: result, dispose() { /* Signatures are returned by value. */ } };
			}
		});
	}
	if (kind === 'linkedEditing') {
		return features.linkedEditingRangeProvider.register(selector, {
			async provideLinkedEditingRanges(model, position, token) {
				const result = await provide<{ ranges: WireRange[]; pattern?: { source: string; flags: string } }>(model, position, token);
				if (!result) { return undefined; }
				const { ranges, pattern } = result;
				return { ranges: ranges.map(reviveRange), wordPattern: pattern && new RegExp(pattern.source, pattern.flags) };
			}
		});
	}
	if (kind === 'onTypeFormatting') {
		return features.onTypeFormattingEditProvider.register(selector, {
			autoFormatTriggerCharacters: provider.triggerCharacters ?? [],
			async provideOnTypeFormattingEdits(model, position, ch, options, token) {
				const edits = await provide<{ range: WireRange; newText: string }[]>(model, position, token, { ch, options });
				return edits?.map(({ range, newText }) => ({ range: reviveRange(range), text: newText }));
			}
		});
	}
	if (kind === 'semanticTokens' || kind === 'semanticTokensRange') {
		const getLegend = (): SemanticTokensLegend => ({
			tokenTypes: Array.isArray(provider.metadata?.tokenTypes) ? provider.metadata.tokenTypes : [],
			tokenModifiers: Array.isArray(provider.metadata?.tokenModifiers) ? provider.metadata.tokenModifiers : []
		});
		type Full = { data: number[]; resultId?: string };
		type Delta = { edits: { start: number; deleteCount: number; data?: number[] }[]; resultId?: string };
		const full = (result: Full) => ({ data: new Uint32Array(result.data), resultId: result.resultId });
		return kind === 'semanticTokensRange' ? features.documentRangeSemanticTokensProvider.register(selector, {
			getLegend,
			onDidChange: changes?.forProvider(kind, provider.providerId),
			async provideDocumentRangeSemanticTokens(model, range, token) {
				const result = await provide<Full>(model, undefined, token, { range: toRange(range) });
				return result && full(result);
			}
		}) : features.documentSemanticTokensProvider.register(selector, {
			getLegend,
			onDidChange: changes?.forProvider(kind, provider.providerId),
			async provideDocumentSemanticTokens(model, lastResultId, token) {
				const result = await provide<Full | Delta>(model, undefined, token, { lastResultId });
				if (!result) { return undefined; }
				return 'edits' in result ? {
					resultId: result.resultId,
					edits: result.edits.map(edit => ({ ...edit, data: edit.data && new Uint32Array(edit.data) }))
				} : full(result);
			},
			releaseDocumentSemanticTokens() { /* The worker keeps no token arrays. */ }
		});
	}
	if (kind === 'evaluatableExpression') {
		return features.evaluatableExpressionProvider.register(selector, {
			async provideEvaluatableExpression(model, position, token) {
				const result = await provide<{ range: WireRange; expression?: string }>(model, position, token);
				return result && { range: reviveRange(result.range), expression: result.expression };
			}
		});
	}
	if (kind === 'inlineValues') {
		return features.inlineValuesProvider.register(selector, {
			onDidChangeInlineValues: changes?.forProvider(kind, provider.providerId),
			async provideInlineValues(model, range, context, token) {
				type Value = Omit<InlineValue, 'range'> & { range: WireRange };
				const values = await provide<Value[]>(model, undefined, token, {
					range: toRange(range), frameId: context.frameId, stoppedLocation: toRange(context.stoppedLocation)
				});
				return values?.map(value => ({ ...value, range: reviveRange(value.range) } as InlineValue));
			}
		});
	}
	if (kind === 'multiDocumentHighlight') {
		return features.multiDocumentHighlightProvider.register(selector, {
			selector,
			async provideMultiDocumentHighlights(model, position, others, token) {
				type Highlights = { uri: string; highlights: { kind?: DocumentHighlight['kind']; range: WireRange }[] };
				const documents = [model, ...others];
				const versions = new Map(documents.map(doc => [doc.uri.toString(), { doc, version: doc.getVersionId() }]));
				const result = await provide<Highlights[]>(model, position, token, { others: others.map(doc => documentParams(doc)) });
				if (!result) { return undefined; }
				const map = new Map<URI, DocumentHighlight[]>();
				for (const { uri, highlights } of result) {
					const match = versions.get(uri);
					if (match && !match.doc.isDisposed() && match.doc.getVersionId() === match.version) {
						map.set(match.doc.uri, highlights.map(({ kind, range }) => ({ kind, range: reviveRange(range) })));
					}
				}
				return map;
			}
		});
	}
	if (kind === 'inlineCompletion') {
		return features.inlineCompletionsProvider.register(selector, {
			groupId: provider.extensionId,
			providerId: ProviderId.fromExtensionId(provider.extensionId),
			displayName: provider.displayName,
			async provideInlineCompletions(model, position, context, token) {
				const params = documentParams(model, position);
				const suggestion = context.selectedSuggestionInfo;
				const range = suggestion?.range;
				const items = await invoke<WireCompletion[]>('provide', {
					...params,
					automatic: context.triggerKind === InlineCompletionTriggerKind.Automatic,
					selected: suggestion && range && {
						text: suggestion.text,
						start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
						end: { line: range.endLineNumber - 1, character: range.endColumn - 1 }
					}
				}, token);
				if (!items?.length || token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== params.version) { return undefined; }
				return { items: items.map(item => ({ ...item, range: item.range && reviveRange(item.range) })) };
			},
			disposeInlineCompletions() { /* Suggestions are returned by value. */ }
		});
	}

	async function prepare(model: ITextModel, position: IPosition, token: CancellationToken) {
		const params = documentParams(model, position);
		const items = await invoke<WireItem[]>('provide', params, token);
		if (!items?.length) { return undefined; }
		const dispose = () => notify({ action: 'release', sessionId: items[0]._sessionId });
		if (token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== params.version) {
			dispose();
			return undefined;
		}
		return { roots: items.map(reviveItem), dispose };
	}

	function expand<T>(action: string, item: CallHierarchyItem, token: CancellationToken) {
		return invoke<T[]>(action, { sessionId: item._sessionId, itemId: item._itemId }, token);
	}

	if (kind === 'callHierarchy') {
		return CallHierarchyProviderRegistry.register(selector, {
			prepareCallHierarchy: prepare,
			async provideIncomingCalls(item, token) {
				const results = await expand<{ from: WireItem; fromRanges: WireRange[] }>('incoming', item, token);
				return results?.map(({ from, fromRanges }) => ({ from: reviveItem(from), fromRanges: fromRanges.map(reviveRange) }));
			},
			async provideOutgoingCalls(item, token) {
				const results = await expand<{ to: WireItem; fromRanges: WireRange[] }>('outgoing', item, token);
				return results?.map(({ to, fromRanges }) => ({ to: reviveItem(to), fromRanges: fromRanges.map(reviveRange) }));
			}
		});
	}

	return TypeHierarchyProviderRegistry.register(selector, {
		prepareTypeHierarchy: prepare,
		provideSupertypes: async (item, token) => (await expand<WireItem>('supertypes', item, token))?.map(reviveItem),
		provideSubtypes: async (item, token) => (await expand<WireItem>('subtypes', item, token))?.map(reviveItem)
	});
}
