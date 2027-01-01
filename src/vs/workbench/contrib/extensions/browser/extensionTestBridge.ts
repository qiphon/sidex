/*---------------------------------------------------------------------------------------------
 * Adapt the desktop worker's controller snapshots to incremental VS Code test
 * diffs. Keep result chains separate from the live tree while tests are running.
 *--------------------------------------------------------------------------------------------*/
import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { MainThreadTesting } from '../../../api/browser/mainThreadTesting.js';
import type { IExtHostContext } from '../../../services/extensions/common/extHostCustomers.js';
import { TestId } from '../../testing/common/testId.js';
import {
	ICallProfileRunHandler, IStartControllerTests, ITestItem, ITestRunProfile, InternalTestItem,
	TestControllerCapability, TestDiffOpType, TestsDiffOp
} from '../../testing/common/testTypes.js';
import type { ExecutionMessage, ExecutionTransport } from './extensionExecutionBridge.js';

type Controller = {
	handle: number;
	items: Map<string, InternalTestItem.Serialized>;
	profiles: Map<number, ITestRunProfile>;
};

export class ExtensionTestBridge extends Disposable {
	private readonly service: MainThreadTesting;
	private readonly controllers = new Map<string, Controller>();
	private readonly runs = new Map<string, { known: Set<string>; tasks: Set<string> }>();

	constructor(
		instantiation: IInstantiationService,
		private readonly rpc: ExecutionTransport,
		private readonly call: (msg: ExecutionMessage, token?: CancellationToken, timeoutMs?: number) => Promise<unknown>,
	) {
		super();
		const proxy = {
			$syncTests: async () => {
				const snapshot = await call({ action: 'snapshot' }) as ExecutionMessage[];
				for (const msg of snapshot) {
					if (msg.action === 'testController' && this.controllers.get(msg.id)?.handle === msg.handle) { this.update(msg); }
				}
			},
			$expandTest: (testId: string, levels: number) => call({
				action: 'expandTest', testId, levels, handle: this.controllers.get(TestId.root(testId))?.handle
			}),
			$refreshTests: (id: string, token: CancellationToken) => call({ action: 'refreshTests', handle: this.controllers.get(id)?.handle }, token),
			$configureRunProfile: (id: string, profileId: number) => call({ action: 'configureTest', handle: this.controllers.get(id)?.handle, profileId }),
			$runControllerTests: (requests: IStartControllerTests[], token: CancellationToken) => this.run(requests, token),
			$startContinuousRun: (requests: ICallProfileRunHandler[], token: CancellationToken) => this.run(requests, token),
			$cancelExtensionTestRun: (runId?: string, taskId?: string) => rpc.send({ action: 'cancelTests', runId, taskId }),
			$disposeRun: (runId: string) => {
				this.runs.delete(runId);
				rpc.send({ action: 'disposeTestRun', runId });
			},
			$getCoverageDetails: (coverageId: string, testId: string | undefined, token: CancellationToken) =>
				call({ action: 'coverageDetails', coverageId, testId }, token),
			$publishTestResults: () => rpc.send({ action: 'completedTest' }),
			$setDefaultRunProfiles: (defaults: Record<string, number[]>) => rpc.send({ action: 'defaultTestProfiles', defaults }),
			$getCodeRelatedToTest: async () => [],
			$getTestsRelatedToCode: async () => [],
			$provideTestFollowups: async () => [],
			$disposeTestFollowups: () => {},
		};
		const context = { getProxy: () => proxy } as unknown as IExtHostContext;
		this.service = this._register(instantiation.createInstance(MainThreadTesting, context));
	}

	private run(requests: ICallProfileRunHandler[], token: CancellationToken) {
		return Promise.all(requests.map(async req => {
			const handle = this.controllers.get(req.controllerId)?.handle;
			if (!handle) { return { error: 'Test controller removed' }; }
			try {
				await this.call({
					action: 'runTests', handle, ...req, include: req.testIds, exclude: req.excludeExtIds, continuous: !('runId' in req)
				}, token, 24 * 60 * 60 * 1000);
				return {};
			} catch (error) {
				return { error: String(error) };
			}
		}));
	}

	remove(id: string): void {
		if (this.controllers.delete(id)) { this.service.$unregisterTestController(id); }
	}

	update(msg: ExecutionMessage): void {
		const { id, handle, label } = msg;
		const capabilities = msg.canRefresh ? TestControllerCapability.Refresh : 0 as TestControllerCapability;
		let current = this.controllers.get(id);
		if (!current) {
			current = { handle, items: new Map(), profiles: new Map() };
			this.controllers.set(id, current);
			this.service.$registerTestController(id, label, capabilities);
		} else {
			this.service.$updateController(id, { label, capabilities });
		}

		const diff: TestsDiffOp.Serialized[] = [];
		const items = new Map<string, InternalTestItem.Serialized>();
		const root = { id, label, expand: msg.expand, tags: [], busy: false, uri: undefined, range: null, description: null, sortText: null, error: null };
		for (const row of [root, ...msg.items]) {
			const {id: extId, expand, ...item} = row;
			const next = {expand, item: {...item, extId}};
			items.set(extId, next);
			const old = current.items.get(extId);
			if (!old) { diff.push({ op: TestDiffOpType.Add, item: next }); }
			else if (JSON.stringify(old) !== JSON.stringify(next)) {
				diff.push({ op: TestDiffOpType.Update, item: {extId, expand, item} });
			}
		}
		for (const itemId of current.items.keys()) {
			if (!items.has(itemId) && items.has(TestId.parentId(itemId)!)) { diff.push({ op: TestDiffOpType.Remove, itemId }); }
		}
		current.items = items;
		if (diff.length) { this.service.$publishDiff(id, diff); }

		const profiles = new Map<number, ITestRunProfile>();
		for (const profile of msg.profiles as ITestRunProfile[]) {
			profiles.set(profile.profileId, profile);
			const old = current.profiles.get(profile.profileId);
			if (!old) { this.service.$publishTestRunProfile(profile); }
			else if (JSON.stringify(old) !== JSON.stringify(profile)) { this.service.$updateTestRunConfig(id, profile.profileId, profile); }
		}
		for (const key of current.profiles.keys()) {
			if (!profiles.has(key)) { this.service.$removeTestProfile(id, key); }
		}
		current.profiles = profiles;
	}

	event(msg: ExecutionMessage): Promise<string> | void {
		const { action, id, runId, testId, taskId } = msg;
		if (action === 'requestTests') {
			return this.service.$runTests({ group: msg.group, targets: msg.targets, exclude: msg.exclude,
				preserveFocus: msg.preserveFocus, continuous: msg.continuous }, CancellationToken.None);
		}
		if (action === 'testRetire') { this.service.$markTestRetired(msg.ids); return; }
		if (action === 'testStart') {
			if (msg.own) {
				this.service.$startedExtensionTestRun({
					id: runId, controllerId: id, include: msg.include, exclude: msg.exclude, profile: msg.profile,
					persist: msg.persist, continuous: msg.continuous, preserveFocus: msg.preserveFocus
				});
			}
			const run = this.runs.get(runId) ?? { known: new Set<string>(), tasks: new Set<string>() };
			run.tasks.add(taskId);
			this.runs.set(runId, run);
			this.service.$startedTestRunTask(runId, {id: taskId, ctrlId: id, name: msg.name, running: true});
			return;
		}

		const run = this.runs.get(runId);
		if (!run?.tasks.has(taskId)) { return; }
		for (const extId of testId ? [testId] : msg.coverage?.testIds ?? []) {
			if (run.known.has(extId)) { continue; }
			const chain: ITestItem.Serialized[] = [];
			for (const part of TestId.fromString(extId).idsToRoot()) {
				const key = part.toString();
				const entry = this.controllers.get(id)?.items.get(key);
				if (!entry) { return; }
				chain.unshift(entry.item);
				if (run.known.has(key)) { break; }
			}
			this.service.$addTestsToRun(id, runId, chain);
			for (const entry of chain) { run.known.add(entry.extId); }
		}
		if (action === 'testCoverage') { this.service.$appendCoverage(runId, taskId, msg.coverage); }
		if (action === 'testState') {
			if (msg.messages?.length) { this.service.$appendTestMessagesInRun(runId, taskId, testId, msg.messages); }
			this.service.$updateTestStateInRun(runId, taskId, testId, msg.state, msg.duration);
		}
		if (action === 'testOutput') { this.service.$appendOutputToRun(runId, taskId, VSBuffer.fromString(msg.output), msg.location, testId); }
		if (action === 'testEnd') {
			this.service.$finishedTestRunTask(runId, taskId);
			if (msg.own) { this.service.$finishedExtensionTestRun(runId); }
			run.tasks.delete(taskId);
			if (!run.tasks.size) { this.runs.delete(runId); }
		}
	}
}
