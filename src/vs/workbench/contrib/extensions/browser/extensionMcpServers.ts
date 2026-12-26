import { Emitter } from '../../../../base/common/event.js';

export interface ExtensionMcpServer {
	readonly label: string;
	readonly transport: 'stdio' | 'http';
	readonly version?: string;
}

const definitions = new Map<string, readonly ExtensionMcpServer[]>();
const changed = new Emitter<void>();
const requested = new Emitter<void>();

export const extensionMcpServers = {
	onDidChange: changed.event,
	onDidRequest: requested.event,
	get entries() { return definitions.entries(); },
	request() { requested.fire(); },
	update(providerId: string, servers: readonly ExtensionMcpServer[]) {
		if (servers.length) { definitions.set(providerId, servers); }
		else { definitions.delete(providerId); }
		changed.fire();
	},
	clear() {
		definitions.clear();
		changed.fire();
	},
};
