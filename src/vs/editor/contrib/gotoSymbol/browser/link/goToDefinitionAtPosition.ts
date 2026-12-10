/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IKeyboardEvent } from '../../../../../base/browser/keyboardEvent.js';
import { startupSpan } from '../../../../../../startup-log.js';
import { CancelablePromise, createCancelablePromise } from '../../../../../base/common/async.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { onUnexpectedError } from '../../../../../base/common/errors.js';
import { MarkdownString } from '../../../../../base/common/htmlContent.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import './goToDefinitionAtPosition.css';
import { CodeEditorStateFlag, EditorState } from '../../../editorState/browser/editorState.js';
import { ICodeEditor, MouseTargetType } from '../../../../browser/editorBrowser.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../../browser/editorExtensions.js';
import { EditorOption } from '../../../../common/config/editorOptions.js';
import { Position } from '../../../../common/core/position.js';
import { IRange, Range } from '../../../../common/core/range.js';
import { IEditorContribution, IEditorDecorationsCollection } from '../../../../common/editorCommon.js';
import { IModelDeltaDecoration, ITextModel } from '../../../../common/model.js';
import { LocationLink } from '../../../../common/languages.js';
import { ILanguageService } from '../../../../common/languages/language.js';
import { ITextModelService } from '../../../../common/services/resolverService.js';
import { ClickLinkGesture, ClickLinkKeyboardEvent, ClickLinkMouseEvent } from './clickLinkGesture.js';
import { PeekContext } from '../../../peekView/browser/peekView.js';
import * as nls from '../../../../../nls.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { DefinitionAction } from '../goToCommands.js';
import { getDefinitionsAtPosition } from '../goToSymbol.js';
import { modulePathAtPosition } from '../../../../common/core/modulePathAt.js';
import { IWordAtPosition } from '../../../../common/core/wordHelper.js';
import { ILanguageFeaturesService } from '../../../../common/services/languageFeatures.js';
import { ModelDecorationInjectedTextOptions } from '../../../../common/model/textModel.js';

export class GotoDefinitionAtPositionEditorContribution implements IEditorContribution {
	public static readonly ID = 'editor.contrib.gotodefinitionatposition';
	static readonly MAX_SOURCE_PREVIEW_LINES = 8;

	private readonly editor: ICodeEditor;
	private readonly toUnhook = new DisposableStore();
	private readonly toUnhookForKeyboard = new DisposableStore();
	private readonly linkDecorations: IEditorDecorationsCollection;
	private currentWordAtPosition: (IWordAtPosition & { lineNumber: number; version: number; model: ITextModel }) | null = null;
	private previousPromise: CancelablePromise<LocationLink[] | null> | null = null;

	constructor(
		editor: ICodeEditor,
		@ITextModelService private readonly textModelResolverService: ITextModelService,
		@ILanguageService private readonly languageService: ILanguageService,
		@ILanguageFeaturesService private readonly languageFeaturesService: ILanguageFeaturesService
	) {
		this.editor = editor;
		this.linkDecorations = this.editor.createDecorationsCollection();

		const linkGesture = new ClickLinkGesture(editor);
		this.toUnhook.add(linkGesture);

		this.toUnhook.add(
			linkGesture.onMouseMoveOrRelevantKeyDown(([mouseEvent, keyboardEvent]) => {
				this.startFindDefinitionFromMouse(mouseEvent, keyboardEvent ?? undefined);
			})
		);

		this.toUnhook.add(
			linkGesture.onExecute((mouseEvent: ClickLinkMouseEvent) => {
				if (this.isEnabled(mouseEvent)) {
					const position = mouseEvent.target.position!;
					const isModulePath = !!modulePathAtPosition(this.editor.getModel(), position);
					this.gotoDefinition(position, mouseEvent.hasSideBySideModifier, isModulePath)
						.catch((error: Error) => {
							onUnexpectedError(error);
						})
						.finally(() => {
							this.removeLinkDecorations();
						});
				}
			})
		);

		this.toUnhook.add(
			linkGesture.onCancel(() => {
				this.cancelPendingDefinition();
			})
		);
	}

	static get(editor: ICodeEditor): GotoDefinitionAtPositionEditorContribution | null {
		return editor.getContribution<GotoDefinitionAtPositionEditorContribution>(
			GotoDefinitionAtPositionEditorContribution.ID
		);
	}

	async startFindDefinitionFromCursor(position: Position) {
		// For issue: https://github.com/microsoft/vscode/issues/46257
		// equivalent to mouse move with meta/ctrl key

		// First find the definition and add decorations
		// to the editor to be shown with the content hover widget
		await this.startFindDefinition(position);
		// Add listeners for editor cursor move and key down events
		// Dismiss the "extended" editor decorations when the user hides
		// the hover widget. There is no event for the widget itself so these
		// serve as a best effort. After removing the link decorations, the hover
		// widget is clean and will only show declarations per next request.
		this.toUnhookForKeyboard.add(
			this.editor.onDidChangeCursorPosition(() => {
				this.cancelPendingDefinition();
				this.toUnhookForKeyboard.clear();
			})
		);
		this.toUnhookForKeyboard.add(
			this.editor.onKeyDown((e: IKeyboardEvent) => {
				if (e) {
					this.cancelPendingDefinition();
					this.toUnhookForKeyboard.clear();
				}
			})
		);
	}

	private startFindDefinitionFromMouse(mouseEvent: ClickLinkMouseEvent, withKey?: ClickLinkKeyboardEvent): void {
		// check if we are active and on a content widget
		if (mouseEvent.target.type === MouseTargetType.CONTENT_WIDGET && this.linkDecorations.length > 0) {
			return;
		}

		if (!this.editor.hasModel() || !this.isEnabled(mouseEvent, withKey)) {
			this.cancelPendingDefinition();
			return;
		}

		const position = mouseEvent.target.position!;

		this.startFindDefinition(position);
	}

	private async startFindDefinition(position: Position): Promise<void> {
		// Dispose listeners for updating decorations when using keyboard to show definition hover
		this.toUnhookForKeyboard.clear();

		// Find word at mouse position
		const model = this.editor.getModel();
		const word = modulePathAtPosition(model, position) ?? model?.getWordAtPosition(position);
		if (!model || !word) {
			this.cancelPendingDefinition();
			return;
		}

		// Return early if word at position is still the same
		if (
			this.currentWordAtPosition &&
			this.currentWordAtPosition.model === model &&
			this.currentWordAtPosition.version === model.getVersionId() &&
			this.currentWordAtPosition.lineNumber === position.lineNumber &&
			this.currentWordAtPosition.startColumn === word.startColumn &&
			this.currentWordAtPosition.endColumn === word.endColumn &&
			this.currentWordAtPosition.word === word.word
		) {
			return;
		}

		this.cancelPendingDefinition();
		this.currentWordAtPosition = { ...word, model, lineNumber: position.lineNumber, version: model.getVersionId() };

		// Find definition and decorate word if found
		const state = new EditorState(
			this.editor,
			CodeEditorStateFlag.Position |
				CodeEditorStateFlag.Value |
				CodeEditorStateFlag.Selection |
				CodeEditorStateFlag.Scroll
		);

		const request = this.previousPromise = createCancelablePromise(token => this.findDefinition(position, token));

		let results: LocationLink[] | null;
		try {
			results = await request;
		} catch (error) {
			if (this.previousPromise === request) { this.cancelPendingDefinition(); onUnexpectedError(error); }
			return;
		}

		if (this.previousPromise !== request) { return; }
		if (!results || !results.length || !state.validate(this.editor)) {
			this.cancelPendingDefinition();
			return;
		}

		const linkRange = results[0].originSelectionRange
			? Range.lift(results[0].originSelectionRange)
			: new Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);

		// Multiple results
		if (results.length > 1) {
			let combinedRange = linkRange;
			for (const { originSelectionRange } of results) {
				if (originSelectionRange) {
					combinedRange = Range.plusRange(combinedRange, originSelectionRange);
				}
			}

			this.addDecoration(
				combinedRange,
				new MarkdownString().appendText(
					nls.localize('multipleResults', 'Click to show {0} definitions.', results.length)
				)
			);
		} else {
			// Single result
			const result = results[0];

			if (!result.uri) {
				return;
			}

			// The destination's content preview is optional; the valid definition
			// must remain clickable even when the preview cannot be loaded.
			this.addDecoration(linkRange, undefined);
			return this.textModelResolverService.createModelReference(result.uri).then(ref => {
				if (this.previousPromise !== request || !state.validate(this.editor)) { ref.dispose(); return; }
				if (!ref.object || !ref.object.textEditorModel) {
					ref.dispose();
					return;
				}

				const {
					object: { textEditorModel }
				} = ref;
				const { startLineNumber } = result.range;

				if (startLineNumber < 1 || startLineNumber > textEditorModel.getLineCount()) {
					// invalid range
					ref.dispose();
					return;
				}

				const previewValue = this.getPreviewValue(textEditorModel, startLineNumber, result);
				const languageId = this.languageService.guessLanguageIdByFilepathOrFirstLine(textEditorModel.uri);
				this.addDecoration(
					linkRange,
					previewValue ? new MarkdownString().appendCodeblock(languageId ? languageId : '', previewValue) : undefined
				);
				ref.dispose();
			}, () => { /* retain the link if the optional preview is unavailable */ });
		}
	}

	private getPreviewValue(textEditorModel: ITextModel, startLineNumber: number, result: LocationLink) {
		let rangeToUse = result.range;
		const numberOfLinesInRange = rangeToUse.endLineNumber - rangeToUse.startLineNumber;
		if (numberOfLinesInRange >= GotoDefinitionAtPositionEditorContribution.MAX_SOURCE_PREVIEW_LINES) {
			rangeToUse = this.getPreviewRangeBasedOnIndentation(textEditorModel, startLineNumber);
		}
		rangeToUse = textEditorModel.validateRange(rangeToUse);
		const previewValue = this.stripIndentationFromPreviewRange(textEditorModel, startLineNumber, rangeToUse);
		return previewValue;
	}

	private stripIndentationFromPreviewRange(textEditorModel: ITextModel, startLineNumber: number, previewRange: IRange) {
		const startIndent = textEditorModel.getLineFirstNonWhitespaceColumn(startLineNumber);
		let minIndent = startIndent;

		for (let endLineNumber = startLineNumber + 1; endLineNumber < previewRange.endLineNumber; endLineNumber++) {
			const endIndent = textEditorModel.getLineFirstNonWhitespaceColumn(endLineNumber);
			minIndent = Math.min(minIndent, endIndent);
		}

		const previewValue = textEditorModel
			.getValueInRange(previewRange)
			.replace(new RegExp(`^\\s{${minIndent - 1}}`, 'gm'), '')
			.trim();
		return previewValue;
	}

	private getPreviewRangeBasedOnIndentation(textEditorModel: ITextModel, startLineNumber: number) {
		const startIndent = textEditorModel.getLineFirstNonWhitespaceColumn(startLineNumber);
		const maxLineNumber = Math.min(
			textEditorModel.getLineCount(),
			startLineNumber + GotoDefinitionAtPositionEditorContribution.MAX_SOURCE_PREVIEW_LINES
		);
		let endLineNumber = startLineNumber + 1;

		for (; endLineNumber < maxLineNumber; endLineNumber++) {
			const endIndent = textEditorModel.getLineFirstNonWhitespaceColumn(endLineNumber);

			if (startIndent === endIndent) {
				break;
			}
		}

		return new Range(startLineNumber, 1, endLineNumber + 1, 1);
	}

	private addDecoration(range: Range, hoverMessage: MarkdownString | undefined): void {
		const newDecorations: IModelDeltaDecoration = {
			range: range,
			options: {
				description: 'goto-definition-link',
				inlineClassName: 'goto-definition-link',
				hoverMessage
			}
		};

		this.linkDecorations.set([newDecorations]);
	}

	private removeLinkDecorations(): void {
		this.linkDecorations.clear();
	}

	private cancelPendingDefinition(): void {
		const previous = this.previousPromise;
		this.previousPromise = null;
		previous?.cancel();
		this.currentWordAtPosition = null;
		this.removeLinkDecorations();
	}

	private isEnabled(mouseEvent: ClickLinkMouseEvent, withKey?: ClickLinkKeyboardEvent): boolean {
		return (
			this.editor.hasModel() &&
			mouseEvent.isLeftClick &&
			mouseEvent.isNoneOrSingleMouseDown &&
			mouseEvent.target.type === MouseTargetType.CONTENT_TEXT &&
			!(mouseEvent.target.detail.injectedText?.options instanceof ModelDecorationInjectedTextOptions) &&
			(mouseEvent.hasTriggerModifier || (withKey ? withKey.keyCodeIsTriggerKey : false)) &&
			this.languageFeaturesService.definitionProvider.has(this.editor.getModel())
		);
	}

	private findDefinition(position: Position, token: CancellationToken): Promise<LocationLink[] | null> {
		const model = this.editor.getModel();
		if (!model) {
			return Promise.resolve(null);
		}

		return getDefinitionsAtPosition(this.languageFeaturesService.definitionProvider, model, position, false, token);
	}

	private async gotoDefinition(position: Position, openToSide: boolean, isModulePath = false): Promise<unknown> {
		this.cancelPendingDefinition();
		this.editor.setPosition(position);
		return this.editor.invokeWithinContext(accessor => {
			const canPeek =
				!isModulePath && !openToSide && this.editor.getOption(EditorOption.definitionLinkOpensInPeek) && !this.isInPeekEditor(accessor);
			const action = new DefinitionAction(
				{ openToSide, openInPeek: canPeek, muteMessage: true },
				{ title: { value: '', original: '' }, id: '', precondition: undefined }
			);
			if (!canPeek) { return action.runEditorCommand(accessor, this.editor); }
			const trace = startupSpan('definition-peek');
			return Promise.resolve(action.runEditorCommand(accessor, this.editor)).then(result => { trace.ready(); return result; }, error => { trace.failed(); throw error; });
		});
	}

	private isInPeekEditor(accessor: ServicesAccessor): boolean | undefined {
		const contextKeyService = accessor.get(IContextKeyService);
		return PeekContext.inPeekEditor.getValue(contextKeyService);
	}

	public dispose(): void {
		this.cancelPendingDefinition();
		this.toUnhook.dispose();
		this.toUnhookForKeyboard.dispose();
	}
}

registerEditorContribution(
	GotoDefinitionAtPositionEditorContribution.ID,
	GotoDefinitionAtPositionEditorContribution,
	EditorContributionInstantiation.BeforeFirstInteraction
);
