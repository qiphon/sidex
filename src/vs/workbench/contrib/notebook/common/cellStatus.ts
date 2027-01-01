import { Emitter } from '../../../../base/common/event.js';
import { toDisposable } from '../../../../base/common/lifecycle.js';

export interface CellStatusItem {
	index: number;
	text: string;
	handle?: number;
	alignment: number;
	priority?: number;
	tooltip?: string;
	ariaLabel?: string;
}

type Request = (data: Record<string, unknown>) => Promise<unknown>;

// Only request cell contents while providers are connected. A single request
// batches the visible cells across all extensions in this workbench.
const providers = new Map<string, Request>();
const changed = new Emitter<void>();

export const cellStatus = {
	get available() { return providers.size > 0; },
	onDidChange: changed.event,
	register(key: string, request: Request) {
		providers.set(key, request);
		changed.fire();
		return toDisposable(() => {
			if (providers.delete(key)) { changed.fire(); }
		});
	},
	async request(data: Record<string, unknown>) {
		return providers.values().next().value?.(data);
	}
};
