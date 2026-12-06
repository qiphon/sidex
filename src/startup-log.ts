type StartupService = 'frontend-boot' | 'nls' | 'workbench-modules' | 'rust-bridge' | 'workbench-services' | 'workbench' | 'extension-client' | 'extension-providers' | 'ai-chat-client' | 'highlight-theme-restore' | 'highlight-theme-load' | 'highlight-grammar-registration' | 'highlight-oniguruma' | 'highlight-grammar' | 'highlight-palette' | 'highlight-first-tokens' | 'highlight-worker' | 'highlight-worker-theme' | 'highlight-model-tokens' | 'definition-lookup' | 'definition-peek' | 'definition-preview' | 'definition-open-target' | 'quick-open-query' | 'quick-open-rank' | 'quick-open-open';
type StartupState = 'starting' | 'ready' | 'failed';

export function startupEvent(service: StartupService, state: StartupState, elapsedMs = 0): void {
	const elapsed = Math.max(0, Math.round(elapsedMs));
	const message = `[Startup] service=${service} state=${state} elapsed_ms=${elapsed}`;
	if (state === 'failed') { console.warn(message); } else { console.info(message); }
	const bridge = (globalThis as { __TAURI_INTERNALS__?: { invoke(command: string, args: object): Promise<unknown> } }).__TAURI_INTERNALS__;
	try {
		void bridge?.invoke('startup_report', { service, state, elapsedMs: elapsed }).catch(() => {});
	} catch { /* startup diagnostics must never prevent the editor from starting */ }
}

export function startupSpan(service: StartupService) {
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
