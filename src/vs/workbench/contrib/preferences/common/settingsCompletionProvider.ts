/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Event } from '../../../../base/common/event.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { Lazy } from '../../../../base/common/lazy.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { Position } from '../../../../editor/common/core/position.js';
import { Range } from '../../../../editor/common/core/range.js';
import {
	CompletionContext,
	CompletionItem,
	CompletionItemInsertTextRule,
	CompletionItemKind,
	CompletionItemProvider,
	CompletionList
} from '../../../../editor/common/languages.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { resourceLanguageSettingsSchemaId } from '../../../../platform/configuration/common/configurationRegistry.js';
import {
	Extensions,
	IJSONContributionRegistry
} from '../../../../platform/jsonschemas/common/jsonContributionRegistry.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { WorkbenchContributionsRegistry } from '../../../common/contributions.js';
import {
	folderSettingsSchemaId,
	profileSettingsSchemaId,
	userSettingsSchemaId,
	workspaceSettingsSchemaId
} from '../../../services/configuration/common/configuration.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';

const settingsSchemas = [
	{ scheme: Schemas.vscodeUserData, pattern: '**/User/settings.json', uri: userSettingsSchemaId },
	{ scheme: Schemas.vscodeUserData, pattern: '**/User/profiles/*/settings.json', uri: profileSettingsSchemaId },
	{ pattern: '**/.vscode/settings.json', uri: folderSettingsSchemaId },
	{ pattern: '**/*.code-workspace', uri: 'vscode://schemas/workspaceConfig' }
];

const settingsSchemaIds = new Set([...settingsSchemas.map(schema => schema.uri), workspaceSettingsSchemaId]);

export class SettingsCompletionProvider extends Disposable implements CompletionItemProvider {
	readonly _debugDisplayName = 'settings.json';
	readonly triggerCharacters = ['"', ':'];
	private readonly languageService = new Lazy(() => this.createLanguageService());

	constructor(
		@ILanguageFeaturesService languageFeatures: ILanguageFeaturesService,
		@IExtensionService private readonly extensionService: IExtensionService
	) {
		super();
		this._register(languageFeatures.completionProvider.register(settingsSchemas, this));
	}

	private async createLanguageService() {
		// Dynamic enums such as editor.defaultFormatter depend on extension discovery.
		const [json] = await Promise.all([
			import('vscode-json-languageservice'),
			this.extensionService.whenInstalledExtensionsRegistered()
		]);
		const registry = Registry.as<IJSONContributionRegistry>(Extensions.JSONContribution);
		const service = json.getLanguageService({
			clientCapabilities: json.ClientCapabilities.LATEST,
			// Resolve references against the workbench only. Never fetch URLs from a settings file.
			schemaRequestService: async uri => {
				// Settings schemas can arrive after extension discovery. Wait for the
				// requested schema, not the whole queue of idle workbench contributions.
				if (settingsSchemaIds.has(uri) && !registry.hasSchemaContent(uri)) {
					const registered = Event.toPromise(
						Event.filter(registry.onDidChangeSchema, id => id === uri && registry.hasSchemaContent(uri)),
						this._store
					);
					try {
						// If registration failed, retain the original fallback at restoration.
						await Promise.race([registered, WorkbenchContributionsRegistry.INSTANCE.whenRestored]);
					} finally {
						registered.cancel();
					}
				}
				const content = registry.getSchemaContent(uri);
				if (!content) {
					throw new Error(`Unknown settings schema: ${uri}`);
				}
				return content;
			}
		});
		service.configure({ schemas: settingsSchemas.map(({ uri, pattern }) => ({ uri, fileMatch: [pattern] })) });
		this._register(registry.onDidChangeSchema(uri => service.resetSchema(uri)));
		this._register(
			this.extensionService.onDidChangeExtensions(() => service.resetSchema(resourceLanguageSettingsSchemaId))
		);
		return { json, service };
	}

	async provideCompletionItems(
		model: ITextModel,
		position: Position,
		_context: CompletionContext,
		token: CancellationToken
	): Promise<CompletionList | undefined> {
		// Suggest filters against subsequent keystrokes using the range at the time of the request.
		const text = model.getValue();
		const version = model.getVersionId();
		const language = model.getLanguageId();
		const { json, service } = await this.languageService.value;
		if (token.isCancellationRequested || model.isDisposed()) {
			return;
		}
		const cursor = { line: position.lineNumber - 1, character: position.column - 1 };
		let document = json.TextDocument.create(model.uri.toString(), language, version, text);
		let parsed = service.parseJSONDocument(document);
		const offset = document.offsetAt(cursor);
		const node = parsed.getNodeFromOffset(offset, true);
		// With auto-closing quotes off, JSONC can treat the following comma or brace as part
		// of an unfinished string. Close it only in the snapshot and exclude that quote from edits.
		const closeString =
			node?.type === 'string' &&
			/[,}\]]/.test(text.charAt(offset)) &&
			offset < node.offset + node.length &&
			text[node.offset + node.length - 1] !== '"';
		if (closeString) {
			document = json.TextDocument.create(
				document.uri,
				language,
				version,
				text.slice(0, offset) + '"' + text.slice(offset)
			);
			parsed = service.parseJSONDocument(document);
		}
		const result = await service.doComplete(document, cursor, parsed);
		if (!result || token.isCancellationRequested || model.isDisposed()) {
			return;
		}
		const suggestions: CompletionItem[] = [];
		for (const item of result.items) {
			if (!item.textEdit || !('range' in item.textEdit)) {
				continue;
			}
			const { start, end } = item.textEdit.range;
			const { documentation, command } = item;
			suggestions.push({
				label: item.labelDetails ? { label: item.label, ...item.labelDetails } : item.label,
				kind: item.kind === json.CompletionItemKind.Property ? CompletionItemKind.Property : CompletionItemKind.Value,
				range: new Range(
					start.line + 1,
					start.character + 1,
					end.line + 1,
					closeString ? position.column : end.character + 1
				),
				insertText: item.textEdit.newText,
				insertTextRules:
					item.insertTextFormat === json.InsertTextFormat.Snippet
						? CompletionItemInsertTextRule.InsertAsSnippet
						: undefined,
				filterText: item.filterText,
				sortText: item.sortText,
				detail: item.detail,
				documentation:
					documentation && typeof documentation !== 'string' ? new MarkdownString(documentation.value) : documentation,
				command: command && { id: command.command, title: command.title, arguments: command.arguments }
			});
		}
		return { suggestions, incomplete: result.isIncomplete };
	}
}
