import { test, expect } from 'bun:test';
import { InstantiationService } from '../../src/vs/platform/instantiation/common/instantiationService.ts';
import { ServiceCollection } from '../../src/vs/platform/instantiation/common/serviceCollection.ts';
import { AbstractExtensionGalleryService } from '../../src/vs/platform/extensionManagement/common/extensionGalleryService.ts';
import { IExtensionsWorkbenchService } from '../../src/vs/workbench/contrib/extensions/common/extensions.ts';

// The terminal contribution declares a MouseEvent subclass at import time.
// Bun's headless tests never dispatch it, so keep the shim local to the import.
async function loadDebugContribution() {
	const needsMouseEvent = typeof globalThis.MouseEvent === 'undefined';
	if (needsMouseEvent) globalThis.MouseEvent = class extends Event {};
	try {
		return await import('../../src/vs/workbench/contrib/debug/browser/tauriDebugContribution.ts');
	} finally {
		if (needsMouseEvent) delete globalThis.MouseEvent;
	}
}

const { TauriDebugContribution } = await loadDebugContribution();

test('empty adapter discovery opens debugger search with the optional language', async () => {
	const searches = [];
	const services = new ServiceCollection([IExtensionsWorkbenchService, {
		openSearch: async query => searches.push(query)
	}]);
	const instantiationService = new InstantiationService(services, true);
	try {
		const contribution = Object.assign(Object.create(TauriDebugContribution.prototype), {
			instantiationService,
			tauriService: { findMarketplaceAdapters: async () => [] }
		});
		await contribution.installAdditionalDebuggers('C++');
		await contribution.installAdditionalDebuggers();
		expect(searches).toEqual(['@category:debuggers C++', '@category:debuggers']);
	} finally {
		instantiationService.dispose();
	}
});

test('discovered adapters still open the picker without resolving the extensions service', async () => {
	let picks;
	const contribution = Object.assign(Object.create(TauriDebugContribution.prototype), {
		tauriService: { findMarketplaceAdapters: async () => [{ extensionName: 'Example' }] },
		quickInputService: { pick: async items => { picks = items; } }
	});
	await contribution.installAdditionalDebuggers('Example');
	expect(picks.at(-1).label).toBe('Example');
});

function galleryEntry(name, versions) {
	return {
		extensionId: name, extensionName: name, publisher: { publisherName: 'example' }, flags: '',
		versions: versions.map(version => ({ version, files: [], assetUri: '', fallbackAssetUri: '' }))
	};
}

test('missing latest versions retry all versions once and preserve valid results in gallery order', async () => {
	const queries = [];
	const service = Object.assign(Object.create(AbstractExtensionGalleryService.prototype), {
		productService: {},
		extensionGalleryManifestService: {
			getExtensionGalleryManifest: async () => ({ resources: [], capabilities: { extensionQuery: {} } })
		},
		telemetryService: { publicLog2() {} },
		queryRawGalleryExtensions: async query => {
			queries.push(query);
			const galleryExtensions = query.flags.includes('IncludeVersions')
				? [galleryEntry('missing', []), galleryEntry('older', ['1.0.0'])]
				: [galleryEntry('older', []), galleryEntry('missing', []), galleryEntry('valid', ['2.0.0'])];
			return { galleryExtensions, total: galleryExtensions.length };
		}
	});
	const page = await service.query({ text: 'category:debuggers' }, {});
	expect(queries).toHaveLength(2);
	expect(queries[1].criteria.map(c => c.value)).toEqual(['older', 'missing']);
	expect(page.firstPage.map(extension => extension.name)).toEqual(['older', 'valid']);
	expect(page.total).toBe(3);
});
