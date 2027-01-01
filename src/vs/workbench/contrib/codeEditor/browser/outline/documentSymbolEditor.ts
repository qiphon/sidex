/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../../base/common/event.js';
import { IDisposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { ICodeEditor } from '../../../../../editor/browser/editorBrowser.js';
import { ICodeEditorService } from '../../../../../editor/browser/services/codeEditorService.js';
import { IPosition } from '../../../../../editor/common/core/position.js';
import { IRange } from '../../../../../editor/common/core/range.js';
import { ScrollType } from '../../../../../editor/common/editorCommon.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { IModelContentChangedEvent } from '../../../../../editor/common/textModelEvents.js';
import { IEditorOptions, TextEditorSelectionRevealType } from '../../../../../platform/editor/common/editor.js';

export interface IDocumentSymbolEditor {
	readonly onDidChangeModel: Event<unknown>;
	readonly onDidChangeModelLanguage: Event<unknown>;
	readonly onDidChangeModelContent: Event<IModelContentChangedEvent>;
	readonly onDidChangeCursorPosition: Event<unknown>;
	readonly onDidDispose: Event<void>;
	getModel(): ITextModel | null;
	getPosition(): IPosition | null;
	reveal(resource: URI, range: IRange, selection: IRange, options: IEditorOptions, sideBySide: boolean): Promise<void>;
	preview(range: IRange): IDisposable;
	captureViewState(): IDisposable;
}

export function codeEditorDocumentSymbolAdapter(editor: ICodeEditor, codeEditorService: ICodeEditorService): IDocumentSymbolEditor {
	return {
		onDidChangeModel: editor.onDidChangeModel,
		onDidChangeModelLanguage: editor.onDidChangeModelLanguage,
		onDidChangeModelContent: editor.onDidChangeModelContent,
		onDidChangeCursorPosition: editor.onDidChangeCursorPosition,
		onDidDispose: editor.onDidDispose,
		getModel: () => editor.getModel(),
		getPosition: () => editor.getPosition(),
		reveal: async (resource, _range, selection, options, sideBySide) => {
			await codeEditorService.openCodeEditor({
				resource,
				options: { ...options, selection, selectionRevealType: TextEditorSelectionRevealType.NearTopIfOutsideViewport }
			}, editor, sideBySide);
		},
		preview: range => {
			editor.revealRangeInCenterIfOutsideViewport(range, ScrollType.Smooth);
			const decorations = editor.createDecorationsCollection([{
				range,
				options: { description: 'document-symbols-outline-range-highlight', className: 'rangeHighlight', isWholeLine: true }
			}]);
			return toDisposable(() => decorations.clear());
		},
		captureViewState: () => {
			const state = editor.saveViewState();
			return toDisposable(() => {
				if (state) {
					editor.restoreViewState(state);
				}
			});
		}
	};
}
