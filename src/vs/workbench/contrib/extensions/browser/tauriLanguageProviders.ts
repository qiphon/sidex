import { VSBuffer, encodeBase64 } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { VSDataTransfer, createStringDataTransferItem, type IReadonlyVSDataTransfer } from '../../../../base/common/dataTransfer.js';
import { HierarchicalKind } from '../../../../base/common/hierarchicalKind.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { Range, type IRange } from '../../../../editor/common/core/range.js';
import type { IPosition } from '../../../../editor/common/core/position.js';
import type { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import type { IModelService } from '../../../../editor/common/services/model.js';
import type { ITextModel } from '../../../../editor/common/model.js';
import type { LanguageSelector } from '../../../../editor/common/languageSelector.js';
import type { SemanticTokensLegend } from '../../../../editor/common/languages.js';
import { LanguageFeatureRegistry } from '../../../../editor/common/languageFeatureRegistry.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { WorkspaceSymbolProviderRegistry } from '../../search/common/search.js';

interface Provider {
	handle: number;
	selector: LanguageSelector;
	extensionId?: string;
	metadata?: {
		triggerCharacters?: string[];
		retriggerCharacters?: string[];
		legend?: SemanticTokensLegend;
		dropMimeTypes?: string[];
		copyMimeTypes?: string[];
		pasteMimeTypes?: string[];
		providedDropEditKinds?: { value: string }[];
		providedPasteEditKinds?: { value: string }[];
		canPrepare?: boolean;
		canPaste?: boolean;
	};
}
export type ProviderCapabilities = Record<string, Provider[]>;
type Params = Record<string, unknown>;
type Invoke = (params: Params, token: CancellationToken, model?: ITextModel) => Promise<any>;
type WireRange = ReturnType<typeof toRange>;

function toPosition(position: IPosition) {
	return { line: position.lineNumber - 1, character: position.column - 1 };
}
function toRange(range: IRange) {
	return {
		start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
		end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
	};
}
function fromRange(range: WireRange) {
	return new Range(range.start.line + 1, range.start.character + 1, range.end.line + 1, range.end.character + 1);
}
function insertText(text: string | { value: string }) {
	return typeof text === 'string' ? text : { snippet: text.value };
}
function asKind(kind: { value: string }) {
	return new HierarchicalKind(kind.value);
}

async function serializeTransfer(data: IReadonlyVSDataTransfer) {
	return Promise.all([...data].map(async ([mime, item]) => {
		const file = item.asFile();
		return [mime, await item.asString(), file && {
			name: file.name, uri: file.uri?.toString(), data: encodeBase64(VSBuffer.wrap(await file.data())),
		}];
	}));
}

interface TransferEdit {
	title?: string;
	kind?: string;
	insertText: string | { value: string };
	yieldTo?: string[];
	edits?: { uri: string; range: WireRange; text: string }[];
}
function editSession(result: TransferEdit[] | null) {
	if (!result?.length) { return undefined; }
	const edits = result.map(item => ({
		title: item.title ?? 'Insert',
		kind: new HierarchicalKind(item.kind ?? ''),
		insertText: insertText(item.insertText),
		yieldTo: item.yieldTo?.map(value => ({ kind: new HierarchicalKind(value) })),
		additionalEdit: item.edits && {
			edits: item.edits.map(edit => ({
				resource: URI.parse(edit.uri), textEdit: { range: fromRange(edit.range), text: edit.text }, versionId: undefined,
			})),
		},
	}));
	return { edits, dispose() {} };
}

let requestCounter = 0;

export function registerLanguageProviders(
	caps: ProviderCapabilities,
	features: ILanguageFeaturesService,
	models: IModelService,
	request: (type: string, params: Params) => Promise<any>,
	send: (type: string, params: Params) => void,
) {
	const registrations = new DisposableStore();
	function invokeFor(kind: string, provider: Provider): Invoke {
		return async (params, token, model) => {
			if (token.isCancellationRequested) { return null; }
			const id = ++requestCounter;
			const cancel = token.onCancellationRequested(() => send('cancelLanguageProvider', { request: id }));
			try {
				return await request('languageProvider', {
					kind, handle: provider.handle, request: id, ...params,
					uri: model?.uri.toString(), version: model?.getVersionId(), languageId: model?.getLanguageId(),
				});
			} finally {
				cancel.dispose();
			}
		};
	}
	for (const entry of caps.inlineCompletion ?? []) {
		const invoke = invokeFor('inlineCompletion', entry);
		registrations.add(features.inlineCompletionsProvider.register(entry.selector, {
			provideInlineCompletions: async (model, position, context, token) => {
				const info = context.selectedSuggestionInfo;
				const items = await invoke({
					position: toPosition(position),
					context: {
						triggerKind: context.triggerKind === 0 ? 1 : 0,
						selectedCompletionInfo: info && { text: info.text, range: toRange(info.range) },
					},
				}, token, model);
				return items && {
					items: items.map((item: any) => ({
						insertText: insertText(item.insertText),
						range: item.range && fromRange(item.range),
						filterText: item.filterText,
						command: item.command && { ...item.command, id: item.command.command },
					})),
				};
			},
			disposeInlineCompletions() {},
		}));
	}
	for (const entry of caps.linkedEditing ?? []) {
		const invoke = invokeFor('linkedEditing', entry);
		registrations.add(features.linkedEditingRangeProvider.register(entry.selector, {
			provideLinkedEditingRanges: async (model, position, token) => {
				const result = await invoke({ position: toPosition(position) }, token, model);
				return result && {
					ranges: result.ranges.map(fromRange),
					wordPattern: result.pattern && new RegExp(result.pattern, result.flags),
				};
			},
		}));
	}
	for (const kind of ['semanticTokens', 'rangeSemanticTokens']) {
		for (const entry of caps[kind] ?? []) {
			const getLegend = () => entry.metadata?.legend ?? { tokenTypes: [], tokenModifiers: [] };
			const invoke = invokeFor(kind, entry);
			const provide = async (model: ITextModel, token: CancellationToken, range?: IRange) => {
				const result = await invoke({ range: range && toRange(range) }, token, model);
				return result && { data: new Uint32Array(result.data), resultId: result.resultId };
			};
			registrations.add(kind === 'semanticTokens'
				? features.documentSemanticTokensProvider.register(entry.selector, {
					getLegend,
					provideDocumentSemanticTokens: (model, _last, token) => provide(model, token),
					releaseDocumentSemanticTokens() {},
				})
				: features.documentRangeSemanticTokensProvider.register(entry.selector, {
					getLegend,
					provideDocumentRangeSemanticTokens: (model, range, token) => provide(model, token, range),
				}));
		}
	}
	for (const entry of caps.evaluatableExpression ?? []) {
		const invoke = invokeFor('evaluatableExpression', entry);
		registrations.add(features.evaluatableExpressionProvider.register(entry.selector, {
			provideEvaluatableExpression: async (model, position, token) => {
				const result = await invoke({ position: toPosition(position) }, token, model);
				return result && { range: fromRange(result.range), expression: result.expression };
			},
		}));
	}
	for (const entry of caps.inlineValues ?? []) {
		const invoke = invokeFor('inlineValues', entry);
		registrations.add(features.inlineValuesProvider.register(entry.selector, {
			provideInlineValues: async (model, range, context, token) => {
				const items = await invoke({
					range: toRange(range), context: { frameId: context.frameId, stoppedLocation: toRange(context.stoppedLocation) },
				}, token, model);
				return items?.map((item: any) => ({
					...item, range: fromRange(item.range),
					type: 'text' in item ? 'text' : 'caseSensitiveLookup' in item ? 'variable' : 'expression',
				}));
			},
		}));
	}
	for (const entry of caps.onTypeFormatting ?? []) {
		const invoke = invokeFor('onTypeFormatting', entry);
		registrations.add(features.onTypeFormattingEditProvider.register(entry.selector, {
			autoFormatTriggerCharacters: entry.metadata?.triggerCharacters ?? [],
			provideOnTypeFormattingEdits: async (model, position, ch, options, token) => {
				const edits = await invoke({ position: toPosition(position), ch, options }, token, model);
				return edits?.map((edit: any) => ({ range: fromRange(edit.range), text: edit.newText }));
			},
		}));
	}
	for (const entry of caps.documentDrop ?? []) {
		const invoke = invokeFor('documentDrop', entry);
		registrations.add(features.documentDropEditProvider.register(entry.selector, {
			id: entry.extensionId,
			dropMimeTypes: entry.metadata?.dropMimeTypes,
			providedDropEditKinds: entry.metadata?.providedDropEditKinds?.map(asKind),
			provideDocumentDropEdits: async (model, position, data, token) =>
				editSession(await invoke({ position: toPosition(position), transfer: await serializeTransfer(data) }, token, model)),
		}));
	}
	for (const entry of caps.documentPaste ?? []) {
		const invoke = invokeFor('documentPaste', entry);
		const meta = entry.metadata;
		registrations.add(features.documentPasteEditProvider.register(entry.selector, {
			id: entry.extensionId,
			copyMimeTypes: meta?.copyMimeTypes ?? [],
			pasteMimeTypes: meta?.pasteMimeTypes ?? [],
			providedPasteEditKinds: meta?.providedPasteEditKinds?.map(asKind) ?? [],
			prepareDocumentPaste: !meta?.canPrepare ? undefined : async (model, ranges, data, token) => {
				const entries = await invoke({
					action: 'prepare', ranges: ranges.map(toRange), transfer: await serializeTransfer(data),
				}, token, model);
				const changes = new VSDataTransfer();
				for (const [mime, value] of entries ?? []) {
					changes.replace(mime, createStringDataTransferItem(value));
				}
				return changes;
			},
			provideDocumentPasteEdits: !meta?.canPaste ? undefined : async (model, ranges, data, context, token) =>
				editSession(await invoke({
					ranges: ranges.map(toRange), transfer: await serializeTransfer(data),
					context: { triggerKind: context.triggerKind, only: context.only?.value },
				}, token, model)),
		}));
	}
	if (caps.workspaceSymbol) {
		registrations.add(WorkspaceSymbolProviderRegistry.register({
			provideWorkspaceSymbols: async query => {
				const symbols = await request('provideWorkspaceSymbols', { query });
				return symbols?.map((item: any) => ({
					...item, location: { uri: URI.parse(item.location.uri), range: fromRange(item.location.range) },
				}));
			},
		}));
	}
	// SideX omits the desktop hierarchy views. Keep command sessions so callers can
	// traverse the exact provider objects returned by prepare, including custom fields.
	for (const kind of ['callHierarchy', 'typeHierarchy']) {
		if (!caps[kind]?.length) { continue; }
		const registry = new LanguageFeatureRegistry<Invoke>();
		for (const entry of caps[kind]) {
			registrations.add(registry.register(entry.selector, invokeFor(kind, entry)));
		}
		const sessions = new Map<string, Invoke>();
		const commands = kind === 'callHierarchy'
			? { prepare: 'PrepareCallHierarchy', incoming: 'ProvideIncomingCalls', outgoing: 'ProvideOutgoingCalls' }
			: { prepare: 'PrepareTypeHierarchy', super: 'ProvideSupertypes', sub: 'ProvideSubtypes' };
		for (const [action, suffix] of Object.entries(commands)) {
			for (const internal of [true, false]) {
				const command = internal ? '_execute' + suffix : 'vscode.' + suffix[0].toLowerCase() + suffix.slice(1);
				registrations.add(CommandsRegistry.registerCommand(command, async (_accessor, arg, position) => {
					let rows;
					if (action === 'prepare') {
						const model = models.getModel(URI.revive(arg as URI));
						const invoke = model && registry.ordered(model)[0];
						if (!invoke) { return []; }
						const sessionId = String(++requestCounter);
						rows = await invoke({
							action, sessionId, position: internal ? toPosition(position as IPosition) : position,
						}, CancellationToken.None, model);
						if (rows?.length) {
							sessions.set(sessionId, invoke);
							if (sessions.size > 20) {
								const first = sessions.keys().next().value!;
								sessions.get(first)!({ action: 'release', sessionId: first }, CancellationToken.None).catch(() => {});
								sessions.delete(first);
							}
						}
					} else {
						const { _sessionId: sessionId, _itemId: itemId } = arg as { _sessionId: string; _itemId: string };
						const invoke = sessions.get(sessionId);
						if (!invoke) { return []; }
						rows = await invoke({
							action, sessionId, itemId,
						}, CancellationToken.None);
					}
					if (!internal) { return rows ?? []; }
					return rows?.map((row: any) => {
						const item = row.from ?? row.to ?? row;
						item.uri = URI.parse(item.uri);
						item.range = fromRange(item.range);
						item.selectionRange = fromRange(item.selectionRange);
						if (row.fromRanges) { row.fromRanges = row.fromRanges.map(fromRange); }
						return row;
					}) ?? [];
				}));
			}
		}
	}
	return registrations;
}
