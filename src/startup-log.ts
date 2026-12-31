type StartupService = 'frontend-entry' | 'workbench-restored' | 'first-text-editor' | 'frontend-boot' | 'nls' | 'workbench-modules' | 'rust-bridge' | 'workbench-services' | 'workbench' | 'extension-client' | 'extension-providers' | 'ai-chat-client' | 'highlight-theme-restore' | 'highlight-theme-load' | 'highlight-grammar-registration' | 'highlight-oniguruma' | 'highlight-grammar' | 'highlight-palette' | 'highlight-first-tokens' | 'highlight-worker' | 'highlight-worker-theme' | 'highlight-model-tokens' | 'definition-lookup' | 'definition-peek' | 'definition-preview' | 'definition-open-target' | 'quick-open-query' | 'quick-open-rank' | 'quick-open-open';
export type VueHighlightService = 'vue-highlight-language' | 'vue-highlight-registration' | 'vue-highlight-fallback' | 'vue-highlight-grammar' | 'vue-highlight-first-tokens' | 'vue-highlight-model-tokens' | 'vue-highlight-model-no-support' | 'vue-highlight-model-too-large' | 'vue-highlight-model-waiting' | 'vue-highlight-model-language-mismatch' | 'vue-highlight-model-initial-state' | 'vue-highlight-worker' | 'vue-highlight-main-thread' | 'vue-highlight-embedded-html' | 'vue-highlight-embedded-ts' | 'vue-highlight-embedded-tsx' | 'vue-highlight-embedded-js' | 'vue-highlight-embedded-jsx' | 'vue-highlight-embedded-css' | 'vue-highlight-embedded-scss' | 'vue-highlight-palette' | 'vue-highlight-read-vue' | 'vue-highlight-parse-vue' | 'vue-highlight-read-html' | 'vue-highlight-parse-html' | 'vue-highlight-read-html-derivative' | 'vue-highlight-parse-html-derivative' | 'vue-highlight-read-ts' | 'vue-highlight-parse-ts' | 'vue-highlight-read-tsx' | 'vue-highlight-parse-tsx' | 'vue-highlight-read-js' | 'vue-highlight-parse-js' | 'vue-highlight-read-jsx' | 'vue-highlight-parse-jsx' | 'vue-highlight-read-css' | 'vue-highlight-parse-css' | 'vue-highlight-read-scss' | 'vue-highlight-parse-scss' | 'vue-highlight-read-js-regexp' | 'vue-highlight-parse-js-regexp' | 'vue-highlight-read-ts-doc' | 'vue-highlight-parse-ts-doc' | 'vue-highlight-read-jsx-doc' | 'vue-highlight-parse-jsx-doc' | 'vue-highlight-read-sassdoc' | 'vue-highlight-parse-sassdoc' | 'vue-highlight-model-sample-single-color' | 'vue-highlight-model-sample-multicolor';
type StartupState = 'starting' | 'ready' | 'failed';
type SelfCheckService = 'self-check-local' | 'self-check-ai' | 'self-check-config' | 'self-check-export';

export function startupEvent(service: StartupService | VueHighlightService | SelfCheckService, state: StartupState, elapsedMs = 0): void {
	const elapsed = Math.max(0, Math.round(elapsedMs));
	const message = `[Startup] service=${service} state=${state} elapsed_ms=${elapsed}`;
	if (state === 'failed') { console.warn(message); } else { console.info(message); }
	const bridge = (globalThis as { __TAURI_INTERNALS__?: { invoke(command: string, args: object): Promise<unknown> } }).__TAURI_INTERNALS__;
	try {
		void bridge?.invoke('startup_report', { service, state, elapsedMs: elapsed }).catch(() => {});
	} catch { /* startup diagnostics must never prevent the editor from starting */ }
}

export function startupSpan(service: StartupService | VueHighlightService | SelfCheckService) {
	const started = performance.now();
	startupEvent(service, 'starting');
	let finished = false;
	const finish = (state: 'ready' | 'failed') => {
		if (finished) { return; }
		finished = true;
		startupEvent(service, state, performance.now() - started);
	};
	return { ready: () => finish('ready'), failed: () => finish('failed') };
}
