/*---------------------------------------------------------------------------------------------
 * SideX desktop extension document drop and paste providers.
 *--------------------------------------------------------------------------------------------*/

import { decodeBase64, encodeBase64, VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { createStringDataTransferItem, type IDataTransferFile, type IReadonlyVSDataTransfer, VSDataTransfer } from '../../../../base/common/dataTransfer.js';
import { createSingleCallFunction } from '../../../../base/common/functional.js';
import { HierarchicalKind } from '../../../../base/common/hierarchicalKind.js';
import { DisposableStore, type IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { type IRange, Range } from '../../../../editor/common/core/range.js';
import type { LanguageSelector } from '../../../../editor/common/languageSelector.js';
import type { DocumentDropEdit, DocumentPasteEdit, WorkspaceEdit, WorkspaceEditMetadata, WorkspaceFileEditOptions } from '../../../../editor/common/languages.js';
import type { ITextModel } from '../../../../editor/common/model.js';
import type { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { localize } from '../../../../nls.js';

type Invoke = <T>(action: string, params: Record<string, unknown>, token: CancellationToken) => Promise<T | undefined>;
type Kind = string | { value: string };
type Metadata = {
	id?: string;
	supportsPrepare?: boolean;
	supportsResolve?: boolean;
	dropMimeTypes?: string[];
	copyMimeTypes?: string[];
	pasteMimeTypes?: string[];
	providedDropEditKinds?: Kind[];
	providedPasteEditKinds?: Kind[];
};
type WirePosition = { line: number; character: number };
type WireChange = {
	uri: string; range: { start: WirePosition; end: WirePosition }; newText: string; insertAsSnippet?: boolean; newEol?: 1 | 2;
} | {
	oldUri?: string; newUri?: string; options?: WorkspaceFileEditOptions; dataId?: string; contents?: string;
};
type WireEdit = {
	title?: string;
	kind?: string;
	yieldTo?: string[];
	insertText: DocumentDropEdit['insertText'];
	additionalEdit?: (WireChange & { metadata?: WorkspaceEditMetadata })[];
};

const files = new Map<string, () => Promise<VSBuffer>>();

export function registerTransferFile(file: IDataTransferFile) {
	const id = generateUuid();
	files.set(id, createSingleCallFunction(async () => VSBuffer.wrap(await file.data())));
	return { id, dispose: () => files.delete(id) };
}

// Only allow reads of handles issued for a live transfer. A path from an
// extension is never used to read a local file.
export async function resolveTransferFile(id: string): Promise<string | undefined> {
	const file = files.get(id);
	return file && encodeBase64(await file());
}

function reviveChanges(changes: WireEdit['additionalEdit'], handles: Set<string>): WorkspaceEdit | undefined {
	if (!changes) { return undefined; }
	return { edits: changes.map(change => {
		if ('uri' in change) {
			const { start, end } = change.range;
			return {
				resource: URI.parse(change.uri), metadata: change.metadata, versionId: undefined,
				textEdit: {
					range: new Range(start.line + 1, start.character + 1, end.line + 1, end.character + 1),
					text: change.newText, insertAsSnippet: change.insertAsSnippet,
					eol: change.newEol === 1 ? 0 : change.newEol === 2 ? 1 : undefined
				}
			};
		}
		const options = { ...change.options };
		if (change.dataId) {
			const file = handles.has(change.dataId) && files.get(change.dataId);
			if (!file) { throw new Error('Transfer file no longer available'); }
			options.contents = file();
		} else if (change.contents !== undefined) {
			options.contents = Promise.resolve(decodeBase64(change.contents));
		}
		return {
			oldResource: change.oldUri ? URI.parse(change.oldUri) : undefined,
			newResource: change.newUri ? URI.parse(change.newUri) : undefined,
			metadata: change.metadata, options
		};
	}) };
}

function serializeRange(range: IRange) {
	return {
		start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
		end: { line: range.endLineNumber - 1, character: range.endColumn - 1 }
	};
}

function reviveKind(kind: Kind): HierarchicalKind {
	return new HierarchicalKind(typeof kind === 'string' ? kind : kind.value);
}

// The editor makes shallow copies when sorting edits. Keep the identity on
// the edit rather than keying a WeakMap by its original object.
const resolveEdit = Symbol('resolveTransferEdit');
type Resolvable = { [resolveEdit]?: (edit: DocumentDropEdit, token: CancellationToken) => Promise<void> };

export function registerTransferProvider(
	kind: 'documentDrop' | 'documentPaste', selector: LanguageSelector, metadata: Metadata, features: ILanguageFeaturesService, invoke: Invoke
): IDisposable {
	const store = new DisposableStore();
	const paste = kind === 'documentPaste';

	async function resolve<T extends DocumentDropEdit>(edit: T, token: CancellationToken): Promise<T> {
		await (edit as Resolvable)[resolveEdit]?.(edit, token);
		return edit;
	}

	async function provide(model: ITextModel, transfer: IReadonlyVSDataTransfer, params: Record<string, unknown>, token: CancellationToken, prepare = false) {
		if (store.isDisposed || token.isCancellationRequested || model.isDisposed()) { return; }
		const version = model.getVersionId();
		const session = { uri: model.uri.toString(), version, sessionId: generateUuid() };
		const handles = new Set<string>();
		let retained = false;
		let sent = false;
		const cleanup = store.add(toDisposable(() => {
			for (const id of handles) { files.delete(id); }
			if (sent && !prepare && metadata.supportsResolve) {
				void invoke('disposeTransfer', session, CancellationToken.None).catch(() => {});
			}
		}));
		const stale = (current: CancellationToken) => store.isDisposed || current.isCancellationRequested || model.isDisposed() || model.getVersionId() !== version;
		try {
			const items = await Promise.all(Array.from(transfer, async ([mime, item]) => {
				const file = item.asFile();
				if (!file) { return { mime, id: item.id, text: await item.asString() }; }
				const { id } = registerTransferFile(file);
				handles.add(id);
				return { mime, file: { id, name: file.name, uri: file.uri?.toString() } };
			}));
			if (stale(token)) { return; }
			const request = { ...session, ...params, items };
			if (prepare) {
				const added = await invoke<{ mime: string; text: string; id: string }[]>('prepareTransfer', request, token);
				if (!added?.length || stale(token)) { return; }
				const clipboard = new VSDataTransfer();
				for (const item of added) { clipboard.replace(item.mime, createStringDataTransferItem(item.text, item.id)); }
				return clipboard;
			}
			sent = true;
			const result = await invoke<WireEdit[]>('provide', request, token);
			if (!result?.length || stale(token)) { return; }
			const edits = result.map((item, editId) => ({
				title: item.title ?? (paste ? localize('pasteExtension', 'Paste using {0}', metadata.id ?? 'extension') : localize('dropExtension', 'Drop using {0}', metadata.id ?? 'extension')),
				kind: new HierarchicalKind(item.kind ?? ''),
				insertText: item.insertText,
				yieldTo: item.yieldTo?.map(kind => ({ kind: reviveKind(kind) })),
				additionalEdit: reviveChanges(item.additionalEdit, handles),
				async [resolveEdit](edit: DocumentDropEdit, current: CancellationToken) {
					if (!retained || stale(current)) { return; }
					const resolved = await invoke<WireEdit>('resolveTransfer', { ...session, editId }, current);
					if (!resolved || !retained || stale(current)) { return; }
					if (paste) { edit.insertText = resolved.insertText; }
					if (resolved.additionalEdit) { edit.additionalEdit = reviveChanges(resolved.additionalEdit, handles); }
				}
			}));
			retained = true;
			return { edits, dispose() { retained = false; store.delete(cleanup); } };
		} finally {
			if (!retained) { store.delete(cleanup); }
		}
	}

	if (paste) {
		store.add(features.documentPasteEditProvider.register(selector, {
			id: metadata.id, copyMimeTypes: metadata.copyMimeTypes ?? [], pasteMimeTypes: metadata.pasteMimeTypes ?? [],
			providedPasteEditKinds: metadata.providedPasteEditKinds?.map(reviveKind) ?? [],
			prepareDocumentPaste: metadata.supportsPrepare ? async (model, ranges, transfer, token) => {
				const result = await provide(model, transfer, { ranges: ranges.map(serializeRange) }, token, true);
				return result instanceof VSDataTransfer ? result : undefined;
			} : undefined,
			async provideDocumentPasteEdits(model, ranges, transfer, context, token) {
				const result = await provide(model, transfer, {
					ranges: ranges.map(serializeRange), only: context.only?.value, triggerKind: context.triggerKind
				}, token);
				return result && 'edits' in result ? result : undefined;
			},
			resolveDocumentPasteEdit: metadata.supportsResolve ? resolve<DocumentPasteEdit> : undefined
		}));
	} else {
		store.add(features.documentDropEditProvider.register(selector, {
			id: metadata.id, dropMimeTypes: metadata.dropMimeTypes, providedDropEditKinds: metadata.providedDropEditKinds?.map(reviveKind),
			async provideDocumentDropEdits(model, position, transfer, token) {
				const result = await provide(model, transfer, { position: { line: position.lineNumber - 1, character: position.column - 1 } }, token);
				return result && 'edits' in result ? result : undefined;
			},
			resolveDocumentDropEdit: metadata.supportsResolve ? resolve : undefined
		}));
	}
	return store;
}
