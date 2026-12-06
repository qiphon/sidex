type StartupService = 'frontend-boot' | 'nls' | 'workbench-modules' | 'rust-bridge' | 'workbench-services' | 'workbench' | 'extension-client' | 'extension-providers' | 'ai-chat-client' | 'highlight-theme-restore' | 'highlight-theme-load' | 'highlight-grammar-registration' | 'highlight-oniguruma' | 'highlight-grammar' | 'highlight-palette' | 'highlight-first-tokens' | 'highlight-worker' | 'highlight-worker-theme' | 'highlight-model-tokens' | 'definition-lookup' | 'definition-peek' | 'definition-preview' | 'definition-open-target' | 'quick-open-query' | 'quick-open-rank' | 'quick-open-open';
export type AiDiagnosticService = 'codex-account-discovery' | 'codex-account-consent' | 'codex-account-connect' | 'codex-account-disconnect' | 'codex-account-available' | 'codex-account-expired' | 'codex-account-opt-in' | 'codex-model-catalog' | 'codex-model-fallback' | 'ai-credential-restart' | 'ai-restart-ipc' | 'ai-restart-health' | 'ai-chat-send' | 'ai-chat-first-frame' | 'ai-chat-turn' | 'ai-chat-invalid-frame' | 'ai-chat-reconnect' | 'ai-chat-socket-closed' | 'ai-chat-first-text' | 'ai-model-refresh' | 'ai-model-selection-stale';
type StartupState = 'starting' | 'ready' | 'failed';

export function startupEvent(service: StartupService | AiDiagnosticService, state: StartupState, elapsedMs = 0): void {
	const elapsed = Math.max(0, Math.round(elapsedMs));
	const message = `[Startup] service=${service} state=${state} elapsed_ms=${elapsed}`;
	if (state === 'failed') { console.warn(message); } else { console.info(message); }
	const bridge = (globalThis as { __TAURI_INTERNALS__?: { invoke(command: string, args: object): Promise<unknown> } }).__TAURI_INTERNALS__;
	try {
		void bridge?.invoke('startup_report', { service, state, elapsedMs: elapsed }).catch(() => {});
	} catch { /* startup diagnostics must never prevent the editor from starting */ }
}

export function startupSpan(service: StartupService | AiDiagnosticService) {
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
