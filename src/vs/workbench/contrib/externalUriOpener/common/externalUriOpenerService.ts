/*---------------------------------------------------------------------------------------------
 *  SideX extension URI opener registration.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { URI } from '../../../../base/common/uri.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IDisposable } from '../../../../base/common/lifecycle.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { defaultExternalUriOpenerId } from './configuration.js';

export interface IExternalUriOpener {
	readonly id: string;
	canOpen(uri: URI, token: CancellationToken): Promise<unknown>;
	openExternalUri(uri: URI, ctx: unknown, token: CancellationToken): Promise<boolean>;
}

export interface IExternalOpenerProvider {
	getOpeners(uri: URI): AsyncIterable<IExternalUriOpener>;
}

export const IExternalUriOpenerService = createDecorator<IExternalUriOpenerService>('externalUriOpenerService');
export interface IExternalUriOpenerService {
	readonly _serviceBrand: undefined;
	registerExternalOpenerProvider(provider: IExternalOpenerProvider): { dispose(): void };
}

class ExternalUriOpenerService implements IExternalUriOpenerService {
	declare readonly _serviceBrand: undefined;
	constructor(@IOpenerService private readonly openerService: IOpenerService) {}

	registerExternalOpenerProvider(provider: IExternalOpenerProvider): IDisposable {
		return this.openerService.registerExternalOpener({
			async openExternal(href, ctx, token) {
				if (ctx.preferredOpenerId === defaultExternalUriOpenerId) {
					return false;
				}
				const uri = URI.parse(href);
				let selected: IExternalUriOpener | undefined;
				let priority = 1; // Option-only handlers must be explicitly selected.
				for await (const opener of provider.getOpeners(uri)) {
					if (token.isCancellationRequested) {
						return false;
					}
					if (ctx.preferredOpenerId) {
						if (opener.id === ctx.preferredOpenerId) {
							return opener.openExternalUri(uri, ctx, token);
						}
						continue;
					}
					const candidate = await opener.canOpen(uri, token);
					if (typeof candidate === 'number' && candidate > priority) {
						selected = opener;
						priority = candidate;
					}
				}
				return selected && !token.isCancellationRequested ? selected.openExternalUri(uri, ctx, token) : false;
			}
		});
	}
}
registerSingleton(IExternalUriOpenerService, ExternalUriOpenerService, InstantiationType.Delayed);
