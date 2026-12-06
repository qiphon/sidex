import { startupSpan, type VueHighlightService } from './startup-log.js';

const noop = { ready() {}, failed() {} };
const scopes = new Map<string, string>([
	['text.html.vue', 'vue'], ['text.html.basic', 'html'], ['text.html.derivative', 'html-derivative'],
	['source.ts', 'ts'], ['source.tsx', 'tsx'], ['source.js', 'js'], ['source.js.jsx', 'jsx'],
	['source.css', 'css'], ['source.css.scss', 'scss'], ['source.js.regexp', 'js-regexp'],
	['documentation.injection.ts', 'ts-doc'], ['documentation.injection.js.jsx', 'jsx-doc'], ['source.sassdoc', 'sassdoc']
]);

export function vueHighlightSpan(stage: VueHighlightService, enabled = true) {
	return enabled ? startupSpan(stage) : noop;
}

// Fixed scope identifiers only. Never include file names, URIs, source or errors in persistent logs.
export function vueScopeSpan(scope: string, phase: 'read' | 'parse') {
	const name = scopes.get(scope);
	return name ? vueHighlightSpan(`vue-highlight-${phase}-${name}` as VueHighlightService) : noop;
}

const embedded = new Map<string, VueHighlightService>([
	['html', 'vue-highlight-embedded-html'], ['typescript', 'vue-highlight-embedded-ts'],
	['typescriptreact', 'vue-highlight-embedded-tsx'], ['javascript', 'vue-highlight-embedded-js'],
	['javascriptreact', 'vue-highlight-embedded-jsx'], ['css', 'vue-highlight-embedded-css'], ['scss', 'vue-highlight-embedded-scss']
]);

export function logVueEmbeddedLanguage(language: string) {
	const stage = embedded.get(language);
	if (stage) { vueHighlightSpan(stage).ready(); }
}
