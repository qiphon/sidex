/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellation, raceTimeout } from '../../../../../base/common/async.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { prepareQuery } from '../../../../../base/common/fuzzyScorer.js';
import { KeyCode, KeyMod } from '../../../../../base/common/keyCodes.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { ILanguageFeaturesService } from '../../../../../editor/common/services/languageFeatures.js';
import { IOutlineModelService } from '../../../../../editor/contrib/documentSymbols/browser/outlineModel.js';
import { AbstractGotoSymbolQuickAccessProvider } from '../../../../../editor/contrib/quickAccess/browser/gotoSymbolQuickAccess.js';
import { localize, localize2 } from '../../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../../platform/keybinding/common/keybindingsRegistry.js';
import { Extensions, IQuickAccessRegistry } from '../../../../../platform/quickinput/common/quickAccess.js';
import { IQuickInputService, ItemActivation } from '../../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';

export class GotoSymbolQuickAccessProvider extends AbstractGotoSymbolQuickAccessProvider {
	protected readonly onDidActiveTextEditorControlChange;

	constructor(
		@IEditorService private readonly editorService: IEditorService,
		@ILanguageFeaturesService languageFeatures: ILanguageFeaturesService,
		@IOutlineModelService outlineModel: IOutlineModelService
	) {
		super(languageFeatures, outlineModel);
		this.onDidActiveTextEditorControlChange = editorService.onDidActiveEditorChange;
	}

	protected get activeTextEditorControl() {
		return this.editorService.activeTextEditorControl;
	}

	async getSymbolPicks(
		model: ITextModel, filter: string, options: { extraContainerLabel?: string },
		disposables: DisposableStore, token: CancellationToken
	) {
		if (token.isCancellationRequested) {
			return [];
		}
		// A language extension can still be activating when Quick Open resolves file@symbol.
		const pending = disposables.add(new DisposableStore());
		try {
			const ready = await raceTimeout(raceCancellation(this.waitForLanguageSymbolRegistry(model, pending), token), 8000);
			if (!ready || token.isCancellationRequested) {
				return [];
			}
			return this.doGetSymbolPicks(this.getDocumentSymbols(model, token), prepareQuery(filter), options, token, model);
		} finally {
			disposables.delete(pending);
		}
	}
}

const gotoSymbolId = 'workbench.action.gotoSymbol';
registerAction2(class extends Action2 {
	constructor() {
		super({
			id: gotoSymbolId,
			title: localize2('gotoSymbol', 'Go to Symbol in Editor...'),
			f1: true,
			keybinding: { weight: KeybindingWeight.WorkbenchContrib, primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyO },
			menu: { id: MenuId.MenubarGoMenu, group: '4_symbol_nav', order: 1 }
		});
	}

	override run(accessor: ServicesAccessor): void {
		accessor.get(IQuickInputService).quickAccess.show(GotoSymbolQuickAccessProvider.PREFIX, { itemActivation: ItemActivation.NONE });
	}
});

Registry.as<IQuickAccessRegistry>(Extensions.Quickaccess).registerQuickAccessProvider({
	ctor: GotoSymbolQuickAccessProvider,
	prefix: GotoSymbolQuickAccessProvider.PREFIX,
	contextKey: 'inFileSymbolsPicker',
	placeholder: localize('gotoSymbolQuickAccessPlaceholder', 'Type the name of a symbol to go to.'),
	helpEntries: [
		{ description: localize('gotoSymbolQuickAccess', 'Go to Symbol in Editor'), prefix: GotoSymbolQuickAccessProvider.PREFIX, commandId: gotoSymbolId, commandCenterOrder: 40 },
		{ description: localize('gotoSymbolByCategoryQuickAccess', 'Go to Symbol in Editor by Category'), prefix: GotoSymbolQuickAccessProvider.PREFIX_BY_CATEGORY }
	]
});
