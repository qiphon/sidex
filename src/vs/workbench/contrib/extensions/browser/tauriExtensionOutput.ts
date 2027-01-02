import { Registry } from '../../../../platform/registry/common/platform.js';
import { Extensions, IOutputChannelDescriptor, IOutputChannelRegistry, IOutputService, OUTPUT_VIEW_ID } from '../../../services/output/common/output.js';
import type { IViewsService } from '../../../services/views/common/viewsService.js';

type Channel = Pick<IOutputChannelDescriptor, 'id' | 'label' | 'log' | 'extensionId' | 'languageId'>;

interface OutputUpdate {
	operation: 'register' | 'append' | 'clear' | 'replace' | 'show' | 'hide' | 'dispose';
	descriptor: Channel;
	value?: string;
	preserveFocus?: boolean;
}

// The Output service owns the text and persistence. Keep only IDs here so
// detaching a worker cannot remove a built-in or another extension's channel.
export class DesktopExtensionOutput {
	private readonly registry = Registry.as<IOutputChannelRegistry>(Extensions.OutputChannels);
	private readonly owned = new Set<string>();

	constructor(private readonly output: IOutputService, private readonly views: IViewsService) {}

	restore(channels: Channel[]): void {
		const live = new Set(channels.map(channel => channel.id));
		for (const id of this.owned) {
			if (!live.has(id)) { this.remove(id); }
		}
		for (const descriptor of channels) { this.handle({ operation: 'register', descriptor }); }
	}

	handle({ operation, descriptor, value, preserveFocus }: OutputUpdate): void {
		const { id, label, languageId, log, extensionId } = descriptor;
		if (operation === 'dispose') { return this.remove(id); }
		if (!this.owned.has(id)) {
			if (!id.startsWith('sidex.extension.') || this.registry.getChannel(id)) { return; }
			this.registry.registerChannel({ id, label, languageId, log, extensionId });
			this.owned.add(id);
		}
		switch (operation) {
			case 'append': this.output.getChannel(id)?.append(value ?? ''); break;
			case 'replace': this.output.getChannel(id)?.replace(value ?? ''); break;
			case 'clear': this.output.getChannel(id)?.clear(); break;
			case 'show': void this.output.showChannel(id, preserveFocus); break;
			case 'hide':
				if (this.output.getActiveChannel()?.id === id && this.views.isViewVisible(OUTPUT_VIEW_ID)) {
					this.views.closeView(OUTPUT_VIEW_ID);
				}
		}
	}

	private remove(id: string): void {
		if (this.owned.delete(id)) { this.registry.removeChannel(id); }
	}

	dispose(): void {
		for (const id of this.owned) { this.remove(id); }
	}
}
