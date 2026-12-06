import { URI } from '../../../../base/common/uri.js';
import { ILanguageExtensionPoint } from '../../../../editor/common/languages/language.js';
import { ILanguageIdCodec } from '../../../../editor/common/languages.js';
import { StandardTokenType } from '../../../../editor/common/encodedTokenAttributes.js';
import { IValidGrammarDefinition, IValidEmbeddedLanguagesMap, IValidTokenTypeMap } from './TMScopeRegistry.js';
import type { ITMSyntaxExtensionPoint } from './TMGrammars.js';
import manifestContent from '../../../../../../resources/builtin-extensions/vue-basics/package.json?raw';
import rawVueGrammar from '../../../../../../resources/builtin-extensions/vue-basics/syntaxes/vue.tmLanguage.json?raw';
import htmlManifest from '../../../../../../resources/builtin-extensions/html/package.json?raw';
import tsManifest from '../../../../../../resources/builtin-extensions/typescript-basics/package.json?raw';
import jsManifest from '../../../../../../resources/builtin-extensions/javascript/package.json?raw';
import cssManifest from '../../../../../../resources/builtin-extensions/css/package.json?raw';
import scssManifest from '../../../../../../resources/builtin-extensions/scss/package.json?raw';

interface SyntaxManifest {
	directory: string;
	name: string;
	publisher: string;
	contributes: {
		languages: (Omit<ILanguageExtensionPoint, 'configuration' | 'icon'> & { configuration?: string })[];
		grammars: ITMSyntaxExtensionPoint[];
	};
}
function readManifest(directory: string, content: string): SyntaxManifest {
	return { ...JSON.parse(content), directory };
}
const manifest = readManifest('vue-basics', manifestContent);
// VS Code's TypeScript Basics manifest is named "typescript" but is stored
// under "typescript-basics". Always resolve assets using the physical folder.
const embeddedManifests = [
	readManifest('html', htmlManifest), readManifest('typescript-basics', tsManifest),
	readManifest('javascript', jsManifest), readManifest('css', cssManifest), readManifest('scss', scssManifest)
];
const language = manifest.contributes.languages[0];
const grammar = manifest.contributes.grammars[0];
const extensionId = `${manifest.publisher}.${manifest.name}`;

export function builtinVueLanguage(extensionsRoot?: URI): ILanguageExtensionPoint {
	return {
		...language,
		configuration: extensionsRoot && language.configuration ? URI.joinPath(extensionsRoot, manifest.directory, language.configuration) : undefined
	};
}

export function builtinVueLanguages(extensionsRoot?: URI): ILanguageExtensionPoint[] {
	return [builtinVueLanguage(extensionsRoot), ...embeddedManifests.flatMap(extension => extension.contributes.languages.map(lang => ({
		...lang,
		configuration: extensionsRoot && lang.configuration ? URI.joinPath(extensionsRoot, extension.directory, lang.configuration) : undefined
	})))];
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

function packagedGrammar(extension: SyntaxManifest, contribution: ITMSyntaxExtensionPoint, root: URI, codec: ILanguageIdCodec): IValidGrammarDefinition {
	const embeddedLanguages: IValidEmbeddedLanguagesMap = Object.create(null);
	for (const [scope, id] of Object.entries(contribution.embeddedLanguages ?? {})) {
		const encoded = codec.encodeLanguageId(id);
		if (encoded !== 0) { embeddedLanguages[scope] = encoded; }
	}
	const tokenTypes: IValidTokenTypeMap = Object.create(null);
	for (const [scope, type] of Object.entries(contribution.tokenTypes ?? {})) {
		if (type === 'string') { tokenTypes[scope] = StandardTokenType.String; }
		else if (type === 'comment') { tokenTypes[scope] = StandardTokenType.Comment; }
		else if (type === 'other') { tokenTypes[scope] = StandardTokenType.Other; }
	}
	return {
		language: contribution.language,
		scopeName: contribution.scopeName,
		location: URI.joinPath(root, extension.directory, contribution.path),
		embeddedLanguages,
		tokenTypes,
		injectTo: contribution.injectTo,
		balancedBracketSelectors: contribution.balancedBracketScopes ?? ['*'],
		unbalancedBracketSelectors: contribution.unbalancedBracketScopes ?? [],
		sourceExtensionId: `${extension.publisher}.${extension.name}`
	};
}

export function ensureBuiltinVueGrammar(definitions: IValidGrammarDefinition[], extensionsRoot: URI, codec: ILanguageIdCodec): IValidGrammarDefinition[] {
	// Vue's grammar includes these scopes by name. A valid Vue root alone is
	// insufficient when extension scanning has not yet supplied its dependencies.
	const scopes = new Set(definitions.map(def => def.scopeName));
	const dependencies = embeddedManifests.flatMap(extension => extension.contributes.grammars
		.filter(contribution => !scopes.has(contribution.scopeName))
		.map(contribution => packagedGrammar(extension, contribution, extensionsRoot, codec)));
	const builtin = packagedGrammar(manifest, grammar, extensionsRoot, codec);
	// Register available extension definitions after the fallback dependencies so
	// non-Vue languages keep their ordinary extension precedence.
	return prioritizeBuiltinVueGrammar([...dependencies, ...definitions.filter(def => !isBuiltinVueGrammar(def)), builtin]);
}

export function bundledVueGrammarContent(): string {
	// Keep a small in-bundle copy as a last resort when the WebView cannot
	// retrieve the packaged grammar resource via its custom protocol.
	return rawVueGrammar;
}
