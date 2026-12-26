/*---------------------------------------------------------------------------------------------
 *  SideX timeline provider registry.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../../base/common/uri.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { Disposable, DisposableMap, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';

export interface TimelineItem {
	handle: string;
	source: string;
	id?: string;
	label: string;
	description?: string;
	tooltip?: string;
	timestamp: number;
	accessibilityInformation?: { label: string; role?: string };
	icon?: URI;
	iconDark?: URI;
	themeIcon?: { id: string; color?: { id: string } };
	command?: { id: string; title: string; arguments?: unknown[] };
	contextValue?: string;
}

export interface TimelineOptions {
	cursor?: string;
	limit?: number | { timestamp: number; id?: string };
}

export interface TimelineChangeEvent {
	id: string;
	uri: URI | undefined;
	reset: boolean;
}

export interface Timeline {
	source: string;
	items: TimelineItem[];
	paging?: { cursor: string | undefined };
}

export interface TimelineProvider {
	id: string;
	label: string;
	scheme: string | string[];
	onDidChange?: Event<TimelineChangeEvent>;
	provideTimeline(uri: URI, options: TimelineOptions, token: unknown): Promise<Timeline | undefined>;
	dispose(): void;
}

export interface TimelineProviderDescriptor {
	id: string;
	label: string;
	scheme: string | string[];
}

export const ITimelineService = createDecorator<ITimelineService>('timelineService');
export interface ITimelineService {
	readonly _serviceBrand: undefined;
	onDidChangeProviders: Event<void>;
	onDidChangeTimeline: Event<TimelineChangeEvent>;
	onDidChangeUri: Event<URI>;
	registerTimelineProvider(provider: TimelineProvider): void;
	unregisterTimelineProvider(id: string): void;
	getSources(): TimelineProviderDescriptor[];
	getTimeline(id: string, uri: URI, options: TimelineOptions, token: unknown): Promise<Timeline | undefined>;
}

class TimelineService extends Disposable implements ITimelineService {
	declare readonly _serviceBrand: undefined;
	private readonly providers = new Map<string, TimelineProvider>();
	private readonly registrations = this._register(new DisposableMap<string, IDisposable>());
	private readonly changed = this._register(new Emitter<TimelineChangeEvent>());
	private readonly providersChanged = this._register(new Emitter<void>());
	readonly onDidChangeProviders = this.providersChanged.event;
	readonly onDidChangeTimeline = this.changed.event;
	readonly onDidChangeUri = Event.None;

	registerTimelineProvider(provider: TimelineProvider): void {
		this.unregisterTimelineProvider(provider.id);
		this.providers.set(provider.id, provider);
		const listener = provider.onDidChange?.(event => this.changed.fire(event));
		this.registrations.set(
			provider.id,
			toDisposable(() => {
				listener?.dispose();
				this.providers.delete(provider.id);
				provider.dispose();
			})
		);
		this.providersChanged.fire();
	}

	unregisterTimelineProvider(id: string): void {
		if (this.providers.has(id)) {
			this.registrations.deleteAndDispose(id);
			this.providersChanged.fire();
		}
	}

	getSources(): TimelineProviderDescriptor[] {
		return [...this.providers.values()].map(({ id, label, scheme }) => ({ id, label, scheme }));
	}

	async getTimeline(id: string, uri: URI, options: TimelineOptions, token: unknown): Promise<Timeline | undefined> {
		return this.providers.get(id)?.provideTimeline(uri, options, token);
	}
}
registerSingleton(ITimelineService, TimelineService, InstantiationType.Delayed);
