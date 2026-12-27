import type { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { MainThreadQuickOpen } from '../../../api/browser/mainThreadQuickOpen.js';
import type { ExtHostQuickOpenShape, TransferQuickInput } from '../../../api/common/extHost.protocol.js';

// Adapt the desktop worker's event channel to the same quick inputs as the VS Code extension host.
export class ExtensionQuickInputs {
	private readonly controller: MainThreadQuickOpen;

	constructor(instantiationService: IInstantiationService, send: (params: Record<string, unknown>) => void) {
		const proxy: ExtHostQuickOpenShape = {
			$onDidChangeActive: (sessionId, value) => send({ sessionId, event: 'active', value }),
			$onDidChangeSelection: (sessionId, value) => send({ sessionId, event: 'selection', value }),
			$onDidChangeValue: (sessionId, value) => send({ sessionId, event: 'value', value }),
			$onDidAccept: sessionId => send({ sessionId, event: 'accept' }),
			$onDidHide: sessionId => send({ sessionId, event: 'hide' }),
			$onDidTriggerButton: (sessionId, button, checked) => send({ sessionId, event: 'button', button, checked }),
			$onDidTriggerItemButton: (sessionId, handle, button, checked) => send({ sessionId, event: 'button', handle, button, checked }),
			// One-shot showQuickPick/showInputBox requests use their own response channel.
			$onItemSelected() {},
			$validateInput: async () => undefined,
		};
		this.controller = instantiationService.createInstance(MainThreadQuickOpen, proxy);
	}

	handle(message: { update: TransferQuickInput } | { dispose: number }): void {
		if ('dispose' in message) {
			void this.controller.$dispose(message.dispose);
		} else {
			void this.controller.$createOrUpdate(message.update);
		}
	}

	dispose(): void {
		this.controller.dispose();
	}
}
