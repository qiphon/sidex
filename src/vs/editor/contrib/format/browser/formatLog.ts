import type { CancellationToken } from '../../../../base/common/cancellation.js';
import type { ILogService } from '../../../../platform/log/common/log.js';
import type { DocumentFormattingEditProvider, DocumentRangeFormattingEditProvider } from '../../../common/languages.js';
import type { ITextModel } from '../../../common/model.js';

interface FormatDetails {
	source?: 'explicit' | 'auto' | 'extension-setting';
	configPath?: string | null;
	disableNestedConfig?: boolean;
	result?: 'failed' | 'cancelled';
}

// The editor creates a distinct token for each invocation. Keep diagnostics
// local to it, even when a save and a manual format overlap on the same file.
const requests = new WeakMap<CancellationToken, FormatDetails>();

export function reportFormatDetails(token: CancellationToken, details: FormatDetails): void {
	const request = requests.get(token);
	if (request) {
		Object.assign(request, details);
	}
}

export function startFormatLog(
	log: ILogService,
	model: ITextModel,
	provider: DocumentFormattingEditProvider | DocumentRangeFormattingEditProvider,
	kind: 'document' | 'selection',
	token: CancellationToken
) {
	const start = Date.now();
	const id = provider.extensionId?.value ?? provider.displayName ?? 'unknown';
	const file = model.uri.scheme === 'file' || model.uri.scheme === 'vscode-userdata' ? model.uri.fsPath : model.uri.scheme;
	const prefix = `[SideX-Format] kind=${kind} provider=${id} language=${model.getLanguageId()} file=${JSON.stringify(file)}`;
	const details: FormatDetails = {};
	requests.set(token, details);
	return (outcome: 'applied' | 'unchanged' | 'failed' | 'cancelled', edits = 0) => {
		if (!requests.delete(token)) {
			return;
		}
		const result = outcome === 'cancelled' ? outcome : details.result ?? outcome;
		const config = details.source
			? ` source=${details.source} configPath=${JSON.stringify(details.configPath ?? null)} disableNestedConfig=${details.disableNestedConfig}`
			: '';
		// Never include edits, buffer contents, or CLI stderr (which can contain source).
		const message = `${prefix}${config} result=${result} edits=${edits} elapsedMs=${Date.now() - start}`;
		if (result === 'failed') {
			log.error(message);
		} else {
			log.info(message);
		}
	};
}
