/*---------------------------------------------------------------------------------------------
 * SideX desktop extension language providers.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellation } from '../../../../base/common/async.js';
import type { CancellationToken } from '../../../../base/common/cancellation.js';
import type { IDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import type { IPosition } from '../../../../editor/common/core/position.js';
import { Range } from '../../../../editor/common/core/range.js';
import type { LanguageSelector } from '../../../../editor/common/languageSelector.js';
import { InlineCompletionTriggerKind, ProviderId, type InlineCompletion } from '../../../../editor/common/languages.js';
import type { ITextModel } from '../../../../editor/common/model.js';
import type { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { CallHierarchyProviderRegistry, type CallHierarchyItem } from '../../callHierarchy/common/callHierarchy.js';
import { TypeHierarchyProviderRegistry } from '../../typeHierarchy/common/typeHierarchy.js';

type ProviderKind = 'inlineCompletion' | 'callHierarchy' | 'typeHierarchy';
type Request = <T>(type: string, params: Record<string, unknown>) => Promise<T>;
type WirePosition = { line: number; character: number };
type WireRange = { start: WirePosition; end: WirePosition };
type WireItem = Omit<CallHierarchyItem, 'uri' | 'range' | 'selectionRange'> & { uri: string; range: WireRange; selectionRange: WireRange };
type WireCompletion = Omit<InlineCompletion, 'range'> & { range?: WireRange };
type Provider = { selector: unknown; providerId?: number; extensionId?: string; displayName?: string };

function reviveRange({ start, end }: WireRange): Range {
	return new Range(start.line + 1, start.character + 1, end.line + 1, end.character + 1);
}

function reviveItem(item: WireItem): CallHierarchyItem {
	return { ...item, uri: URI.parse(item.uri), range: reviveRange(item.range), selectionRange: reviveRange(item.selectionRange) };
}

function documentParams(model: ITextModel, position: IPosition) {
	return {
		uri: model.uri.toString(),
		version: model.getVersionId(),
		position: { line: position.lineNumber - 1, character: position.column - 1 }
	};
}

export function registerDesktopLanguageProvider(kind: ProviderKind, provider: Provider, features: ILanguageFeaturesService, request: Request): IDisposable {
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
