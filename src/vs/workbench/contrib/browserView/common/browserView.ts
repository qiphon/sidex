/*---------------------------------------------------------------------------------------------
 *  SideX browser editor service boundary for web extensions.
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { Event } from '../../../../base/common/event.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';

export const IBrowserViewCDPService = createDecorator<IBrowserViewCDPService>('browserViewCDPService');
export interface IBrowserViewCDPService {
	readonly _serviceBrand: undefined;
	createSessionGroup(...args: any[]): any;
	destroySessionGroup(...args: any[]): any;
	sendCDPMessage(...args: any[]): any;
	onCDPMessage(...args: any[]): any;
	onDidDestroy(...args: any[]): any;
}

// SideX does not bundle Chromium's browser editor. Report this at the point
// of use so other WebWorker extension APIs remain available.
class BrowserViewCDPService implements IBrowserViewCDPService {
	declare readonly _serviceBrand: undefined;
	async createSessionGroup(): Promise<never> {
		throw new Error('Browser CDP sessions are unavailable in SideX.');
	}
	async sendCDPMessage(): Promise<never> {
		throw new Error('Browser CDP sessions are unavailable in SideX.');
	}
	async destroySessionGroup(): Promise<void> {}
	onCDPMessage(): Event<unknown> {
		return Event.None;
	}
	onDidDestroy(): Event<unknown> {
		return Event.None;
	}
}
registerSingleton(IBrowserViewCDPService, BrowserViewCDPService, InstantiationType.Delayed);
