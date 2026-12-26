/*---------------------------------------------------------------------------------------------
 *  SideX shared custom editor models and capabilities.
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IDisposable, IReference, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';

export interface ICustomEditorModel {
	readonly viewType: string;
	isDirty(): boolean;
	onDidChangeDirty: any;
}

export const ICustomEditorService = createDecorator<ICustomEditorService>('customEditorService');
export interface ICustomEditorService {
	readonly _serviceBrand: undefined;
	readonly models: any;
	registerCustomEditorCapabilities(viewType: string, capabilities: any): any;
}

interface ModelEntry {
	readonly model: Promise<ICustomEditorModel & IDisposable>;
	readonly resource: string;
	readonly viewType: string;
	refs: number;
}

class CustomEditorModels {
	private readonly entries = new Map<string, ModelEntry>();

	add(resource: URI, viewType: string, model: ModelEntry['model']): Promise<IReference<ICustomEditorModel>> {
		const key = JSON.stringify([resource.toString(), viewType]);
		if (this.entries.has(key)) {
			throw new Error('Duplicate custom editor model');
		}
		this.entries.set(key, { resource: resource.toString(), viewType, model: Promise.resolve(model), refs: 0 });
		return this.tryRetain(resource, viewType)!;
	}

	tryRetain(resource: URI, viewType: string): Promise<IReference<ICustomEditorModel>> | undefined {
		const key = JSON.stringify([resource.toString(), viewType]);
		const entry = this.entries.get(key);
		if (!entry) {
			return undefined;
		}
		entry.refs++;
		return entry.model.then(
			object => {
				const ref = toDisposable(() => {
					if (--entry.refs === 0 && this.entries.get(key) === entry) {
						this.entries.delete(key);
						object.dispose();
					}
				});
				return { object, dispose: () => ref.dispose() };
			},
			err => {
				if (this.entries.get(key) === entry) {
					this.entries.delete(key);
				}
				throw err;
			}
		);
	}

	get(resource: URI, viewType: string) {
		return this.entries.get(JSON.stringify([resource.toString(), viewType]))?.model;
	}

	getAllModels(resource: URI) {
		return Promise.all(
			[...this.entries.values()].filter(entry => entry.resource === resource.toString()).map(entry => entry.model)
		);
	}

	disposeAllModelsForView(viewType: string): void {
		for (const [key, entry] of this.entries) {
			if (entry.viewType === viewType) {
				this.entries.delete(key);
				void entry.model.then(
					model => model.dispose(),
					() => undefined
				);
			}
		}
	}
}

class CustomEditorService implements ICustomEditorService {
	declare readonly _serviceBrand: undefined;
	readonly models = new CustomEditorModels();
	private readonly capabilities = new Map<string, unknown>();

	registerCustomEditorCapabilities(viewType: string, capabilities: unknown): IDisposable {
		this.capabilities.set(viewType, capabilities);
		return toDisposable(() => this.capabilities.delete(viewType));
	}
}
registerSingleton(ICustomEditorService, CustomEditorService, InstantiationType.Delayed);
