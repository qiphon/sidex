import { distinct, equals } from '../../../../base/common/arrays.js';
import { parse, ParseError } from '../../../../base/common/json.js';
import { Disposable, DisposableMap, DisposableStore } from '../../../../base/common/lifecycle.js';
import { isObject, isStringArray } from '../../../../base/common/types.js';
import { URI } from '../../../../base/common/uri.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { CharacterPair, CommentRule, IAutoClosingPairConditional, LanguageConfiguration } from '../../../../editor/common/languages/languageConfiguration.js';
import { ILanguageConfigurationService } from '../../../../editor/common/languages/languageConfigurationRegistry.js';
import { IExtensionResourceLoaderService } from '../../../../platform/extensionResourceLoader/common/extensionResourceLoader.js';
import { ILogService } from '../../../../platform/log/common/log.js';

function isPair(value: unknown): value is CharacterPair {
	return isStringArray(value) && value.length === 2 && !!value[0] && !!value[1];
}

// The extension file format allows both [open, close] and { open, close, notIn }.
// An explicitly empty array disables a feature, whereas an absent one inherits it.
function readPairs(value: unknown, surrounding: boolean): IAutoClosingPairConditional[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const result: IAutoClosingPairConditional[] = [];
	for (const pair of value) {
		const [open, close] = Array.isArray(pair) && pair.length === 2 ? pair : [pair?.open, pair?.close];
		if (typeof open !== 'string' || !open || typeof close !== 'string' || (!surrounding && !close)) {
			continue;
		}
		if (surrounding || pair.notIn === undefined) {
			result.push({ open, close });
		} else if (isStringArray(pair.notIn)) {
			result.push({ open, close, notIn: pair.notIn });
		}
	}
	return result.length || !value.length ? result : undefined;
}

function readComments(value: unknown): CommentRule | undefined {
	if (!isObject(value)) {
		return undefined;
	}
	const { lineComment, blockComment } = value as Record<string, unknown>;
	const comments: CommentRule = {};
	if (typeof lineComment === 'string' && lineComment) {
		comments.lineComment = lineComment;
	} else if (isObject(lineComment)) {
		const { comment, noIndent } = lineComment as Record<string, unknown>;
		if (typeof comment === 'string' && comment) {
			comments.lineComment = { comment, noIndent: noIndent === true };
		}
	}
	if (isPair(blockComment)) {
		comments.blockComment = blockComment;
	}
	// An empty object would override valid comment rules from another contribution.
	return comments.lineComment || comments.blockComment ? comments : undefined;
}

function languageRules(config: Record<string, unknown>): LanguageConfiguration {
	const rules: LanguageConfiguration = { comments: readComments(config.comments) };
	for (const key of ['brackets', 'colorizedBracketPairs'] as const) {
		const pairs = config[key];
		if (Array.isArray(pairs)) {
			const valid = pairs.filter(isPair);
			if (valid.length || !pairs.length) {
				rules[key] = valid;
			}
		}
	}
	rules.autoClosingPairs = readPairs(config.autoClosingPairs, false);
	rules.surroundingPairs = readPairs(config.surroundingPairs, true);
	if (typeof config.autoCloseBefore === 'string') {
		rules.autoCloseBefore = config.autoCloseBefore;
	}
	return rules;
}

/** Load the same language rules for restored editors and embedded languages, even before the JS host starts. */
export class LanguageConfigurationFileHandler extends Disposable {
	private readonly requested = new Map<string, string[]>();
	private readonly registrations = this._register(new DisposableMap<string, DisposableStore>());

	constructor(
		@ILanguageService private readonly languages: ILanguageService,
		@IExtensionResourceLoaderService private readonly resources: IExtensionResourceLoaderService,
		@ILanguageConfigurationService private readonly configurations: ILanguageConfigurationService,
		@ILogService private readonly log: ILogService
	) {
		super();
		this._register(languages.onDidRequestBasicLanguageFeatures(id => void this.load(id)));
		this._register(languages.onDidChange(() => {
			// The extension scan can add or remove configuration files after a model opens.
			for (const id of this.requested.keys()) {
				void this.load(id);
			}
		}));
	}

	private async load(id: string): Promise<void> {
		const files = distinct(this.languages.getConfigurationFiles(id), uri => uri.toString());
		const paths = files.map(uri => uri.toString());
		if (equals(this.requested.get(id), paths)) {
			return;
		}
		this.requested.set(id, paths);
		const rules = await Promise.all(files.map(file => this.read(file)));
		if (this._store.isDisposed || this.requested.get(id) !== paths) {
			return;
		}

		const registrations = new DisposableStore();
		for (const rule of rules) {
			if (rule) {
				// Keep manifest order, below configurations registered via the extension API (100).
				registrations.add(this.configurations.register(id, rule, 50));
			}
		}
		this.registrations.set(id, registrations);
	}

	private async read(file: URI): Promise<LanguageConfiguration | undefined> {
		try {
			const errors: ParseError[] = [];
			const config = parse(await this.resources.readExtensionResource(file), errors);
			if (!errors.length && isObject(config)) {
				return languageRules(config as Record<string, unknown>);
			}
			this.log.warn(`Invalid language configuration: ${file.toString()}`);
		} catch (error) {
			this.log.warn(`Cannot load language configuration: ${file.toString()}`, error);
		}
		return undefined;
	}
}
