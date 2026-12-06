import { URI } from '../../../../base/common/uri.js';
import { ILanguageExtensionPoint } from '../../../../editor/common/languages/language.js';
import { ILanguageIdCodec } from '../../../../editor/common/languages.js';
import { IValidGrammarDefinition, IValidEmbeddedLanguagesMap } from './TMScopeRegistry.js';
import manifestContent from '../../../../../../resources/builtin-extensions/vue-basics/package.json?raw';
import rawVueGrammar from '../../../../../../resources/builtin-extensions/vue-basics/syntaxes/vue.tmLanguage.json?raw';

const manifest = JSON.parse(manifestContent) as typeof import('../../../../../../resources/builtin-extensions/vue-basics/package.json');
const language = manifest.contributes.languages[0];
const grammar = manifest.contributes.grammars[0];
const extensionId = `${manifest.publisher}.${manifest.name}`;

export function builtinVueLanguage(extensionsRoot?: URI): ILanguageExtensionPoint {
	return {
		...language,
		configuration: extensionsRoot ? URI.joinPath(extensionsRoot, manifest.name, language.configuration) : undefined
	};
}

export function isBuiltinVueGrammar(def: IValidGrammarDefinition): boolean {
	return def.language === language.id && def.scopeName === grammar.scopeName && def.sourceExtensionId?.toLowerCase() === extensionId;
}

export function prioritizeBuiltinVueGrammar(definitions: IValidGrammarDefinition[]): IValidGrammarDefinition[] {
	const builtin = definitions.find(isBuiltinVueGrammar);
	if (!builtin) { return definitions; }
	// A Vue extension may contribute the same scope or a different root scope.
	// Keep its other scopes/injections available, but use the tested bundled
	// root grammar for lexical coloring independently of extension activation.
	return [...definitions.filter(def => def.scopeName !== grammar.scopeName), builtin];
}

export function ensureBuiltinVueGrammar(definitions: IValidGrammarDefinition[], extensionsRoot: URI, codec: ILanguageIdCodec): IValidGrammarDefinition[] {
	const embeddedLanguages: IValidEmbeddedLanguagesMap = Object.create(null);
	for (const [scope, id] of Object.entries(grammar.embeddedLanguages)) {
		const encoded = codec.encodeLanguageId(id);
		if (encoded !== 0) { embeddedLanguages[scope] = encoded; }
	}
	const builtin: IValidGrammarDefinition = {
		language: language.id,
		scopeName: grammar.scopeName,
		location: URI.joinPath(extensionsRoot, manifest.name, grammar.path),
		embeddedLanguages,
		tokenTypes: Object.create(null),
		balancedBracketSelectors: ['*'],
		unbalancedBracketSelectors: [],
		sourceExtensionId: extensionId
	};
	return prioritizeBuiltinVueGrammar([...definitions.filter(def => !isBuiltinVueGrammar(def)), builtin]);
}

export function bundledVueGrammarContent(): string {
	// Keep a small in-bundle copy as a last resort when the WebView cannot
	// retrieve the packaged grammar resource via its custom protocol.
	return rawVueGrammar;
}
