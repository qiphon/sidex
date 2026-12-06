import { startupSpan, type AiDiagnosticService } from './startup-log.js';

const noop = { ready() {}, failed() {} };

export function diagnosticSpan(stage: AiDiagnosticService, enabled = true) {
	return enabled ? startupSpan(stage) : noop;
}

// Never forward values or thrown errors; only allowlisted stage/state/duration.
export async function traceDiagnostic<T>(stage: AiDiagnosticService, operation: () => Promise<T>, successful: (value: T) => boolean = () => true, enabled = true): Promise<T> {
	const trace = diagnosticSpan(stage, enabled);
	try {
		const value = await operation();
		if (successful(value)) { trace.ready(); } else { trace.failed(); }
		return value;
	} catch (error) {
		trace.failed();
		throw error;
	}
}
