/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './formatActionsMultiple.js';
import './formatActionsNone.js';
import { getModifiedRanges } from './formatModified.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { formatDocumentRangesWithSelectedProvider, formatDocumentWithSelectedProvider, FormattingMode } from '../../../../editor/contrib/format/browser/format.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { Progress } from '../../../../platform/progress/common/progress.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { SaveReason } from '../../../common/editor.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';

class FormatOnSave extends Disposable {
	constructor(
		@ITextFileService textFiles: ITextFileService,
		@IConfigurationService config: IConfigurationService,
		@IInstantiationService instantiation: IInstantiationService
	) {
		super();
		this._register(textFiles.files.addSaveParticipant({
			participate: async (file, context, _progress, token) => {
				const model = file.textEditorModel;
				if (!model || context.reason === SaveReason.AUTO || token.isCancellationRequested) {
					return;
				}
				const overrides = { resource: model.uri, overrideIdentifier: model.getLanguageId() };
				if (!config.getValue<boolean>('editor.formatOnSave', overrides)) {
					return;
				}
				const mode = config.getValue<string>('editor.formatOnSaveMode', overrides);
				if (mode === 'modifications' || mode === 'modificationsIfAvailable') {
					const version = model.getVersionId();
					const ranges = await instantiation.invokeFunction(getModifiedRanges, model);
					if (token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId()) {
						return;
					}
					if (ranges?.length) {
						await instantiation.invokeFunction(formatDocumentRangesWithSelectedProvider, model, ranges, FormattingMode.Silent, Progress.None, token, false);
					}
					if (ranges !== null || mode === 'modifications') {
						return;
					}
				}
				await instantiation.invokeFunction(formatDocumentWithSelectedProvider, model, FormattingMode.Silent, Progress.None, token);
			}
		}));
	}
}

registerWorkbenchContribution2('workbench.contrib.formatOnSave', FormatOnSave, WorkbenchPhase.BlockRestore);
