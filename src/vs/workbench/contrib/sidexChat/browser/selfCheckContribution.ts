import { SelfCheck, TOKENIZATION_KEY } from '../../../../../self-check.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';

let instance: SelfCheck | undefined;
export function getSelfCheck(): SelfCheck | undefined { return instance; }

class SelfCheckContribution implements IWorkbenchContribution {
	static readonly ID = 'sidex.selfCheck';
	constructor(@IConfigurationService configuration: IConfigurationService) {
		const bridge = (globalThis as { __TAURI_INTERNALS__?: { invoke(command: string, args?: Record<string, unknown>): Promise<unknown> } }).__TAURI_INTERNALS__;
		if (!bridge || instance) { return; }
		instance = new SelfCheck({
			invoke: (command, args) => bridge.invoke(command, args),
			read: () => configuration.inspect(TOKENIZATION_KEY).userLocalValue,
			write: value => configuration.updateValue(TOKENIZATION_KEY, value, ConfigurationTarget.USER_LOCAL),
		});
		// Do not compete with restoring the editor or starting its services.
		setTimeout(() => { void instance?.start(); }, 10000);
	}
}

registerWorkbenchContribution2(SelfCheckContribution.ID, SelfCheckContribution, WorkbenchPhase.AfterRestored);
