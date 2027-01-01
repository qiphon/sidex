import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { Emitter } from '../../../../base/common/event.js';
import type { ILogService } from '../../../../platform/log/common/log.js';
import type { DocumentFormattingEditProvider, DocumentRangeFormattingEditProvider, OnTypeFormattingEditProvider } from '../../../common/languages.js';
import type { ITextModel } from '../../../common/model.js';

interface FormatDetails {
	source?: 'explicit' | 'auto' | 'extension-setting';
	configPath?: string | null;
	requestedConfigPath?: string | null;
	disableNestedConfig?: boolean;
	result?: 'failed' | 'cancelled';
	reason?: string;
}

type Kind = 'document' | 'selection' | 'on-type';
type Formatter = DocumentFormattingEditProvider | DocumentRangeFormattingEditProvider | OnTypeFormattingEditProvider;
const events = new Emitter<{ message: string; failed: boolean; logged: boolean }>();
export const onDidLogFormat = events.event;
const reasons = new Set(['invalid-workspace', 'invalid-config-path', 'config-not-found', 'runtime-unavailable',
	'formatter-failed', 'timeout', 'io', 'invalid-output', 'settings-changed', 'provider-error', 'no-provider-selected', 'untrusted', 'stale']);

// Each invocation has its own token, including nested commands and overlapping saves.
const requests = new WeakMap<CancellationToken, FormatDetails>();

export function reportFormatDetails(token: CancellationToken, details: FormatDetails): void {
	const request = requests.get(token);
	if (request && !request.result) { Object.assign(request, details); }
}

export function formatAborted(token: CancellationToken): boolean {
	return token.isCancellationRequested || !!requests.get(token)?.result;
}

function safePath(path: string | null | undefined): string {
	// A malformed setting can contain an entire URL, even after joining it to a directory.
	if (typeof path !== 'string') { return 'null'; }
	if (/[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
		if (!/^file:\/\/\//i.test(path) || /[?#]/.test(path)) { return '"<redacted>"'; }
	}
	return JSON.stringify(path);
}

export function startFormatLog(log: ILogService | undefined, model: ITextModel, provider: Formatter | undefined, kind: Kind, token: CancellationToken) {
	const start = Date.now();
	const id = provider?.extensionId?.value ?? (provider && 'displayName' in provider ? provider.displayName : undefined) ?? 'unknown';
	const file = model.uri.scheme === 'file' || model.uri.scheme === 'vscode-userdata' ? model.uri.fsPath : model.uri.scheme;
	const prefix = `[SideX-Format] kind=${kind} provider=${id} language=${model.getLanguageId()} file=${JSON.stringify(file)}`;
	const details: FormatDetails = {};
	requests.set(token, details);
	return (outcome: 'applied' | 'provided' | 'unchanged' | 'failed' | 'cancelled' | 'skipped', edits = 0) => {
		if (!requests.delete(token)) { return; }
		const result = outcome === 'cancelled' ? outcome : details.result ?? outcome;
		const config = details.source
			? ` source=${details.source} configPath=${safePath(details.configPath)} disableNestedConfig=${details.disableNestedConfig}`
			: '';
		const requested = details.requestedConfigPath === undefined ? '' : ` requestedConfigPath=${safePath(details.requestedConfigPath)}`;
		const reason = details.reason && reasons.has(details.reason) ? details.reason :
			result === 'failed' ? 'provider-error' : result === 'skipped' ? 'no-provider-selected' : undefined;
		// Raw exception messages, stderr and edits can contain the entire document.
		const message = (`${prefix}${config}${requested} result=${result} edits=${edits} elapsedMs=${Date.now() - start}` +
			(reason ? ' reason=' + reason : '')).replace(/[\r\n]/g, ' ');
		const failed = result === 'failed';
		log?.[failed ? 'error' : 'info'](message);
		events.fire({ message, failed, logged: !!log });
	};
}
