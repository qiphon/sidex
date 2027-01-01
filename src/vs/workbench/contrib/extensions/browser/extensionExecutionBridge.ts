/*---------------------------------------------------------------------------------------------
 * SideX desktop extension execution. The worker owns JavaScript callbacks. The
 * workbench's normal main-thread services own tasks, DAP sessions and test runs.
 *--------------------------------------------------------------------------------------------*/
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Disposable, DisposableMap, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { MainThreadTask } from '../../../api/browser/mainThreadTask.js';
import { MainThreadDebugService } from '../../../api/browser/mainThreadDebugService.js';
import type { IDebugSessionFullDto } from '../../../api/common/extHost.protocol.js';
import type { IExtHostContext } from '../../../services/extensions/common/extHostCustomers.js';
import { IDebugService } from '../../debug/common/debug.js';
import { convertToDAPaths, convertToVSCPaths } from '../../debug/common/debugUtils.js';
import { TauriExecutableDebugAdapter } from '../../debug/tauri/tauriDebugAdapter.js';
import { ITerminalService } from '../../terminal/browser/terminal.js';
import { ExtensionTestBridge } from './extensionTestBridge.js';

// The request/response transport is bound to one worker socket. Old replies must
// never reach a replacement worker, even if it reuses the same numeric handle.
export interface ExecutionTransport {
	windowId?: string;
	send(params: Record<string, unknown>): void;
	request(params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
	reply(id: number, value: unknown): void;
}

function proxyContext(proxy: object): IExtHostContext {
	return { getProxy: () => proxy } as unknown as IExtHostContext;
}

export type ExecutionMessage = Record<string, any>;

export class ExtensionExecutionBridge extends Disposable {
	private readonly registrations = this._register(new DisposableMap<number>());
	private readonly factories = new Map<string, number>();
	private readonly owners = new Map<number, string>();
	private readonly nativeAdapters = this._register(new DisposableMap<number, TauriExecutableDebugAdapter>());
	private readonly debug: MainThreadDebugService;
	private tasks?: MainThreadTask;
	private tests?: ExtensionTestBridge;
	private operationId = 0;

	constructor(
		private readonly rpc: ExecutionTransport,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@ICommandService commands: ICommandService,
		@ILogService private readonly log: ILogService,
		@IDebugService private readonly debugService: IDebugService,
	) {
		super();
		this.debug = this._register(instantiation.createInstance(MainThreadDebugService, proxyContext(this.debugProxy())));
		const active = this.debugService.getViewModel().focusedSession;
		if (active) { rpc.send({ action: 'debugSession', kind: 'focus', session: this.debug.getSessionDto(active) }); }
		// Do not activate every task runner and debugger during editor startup.
		this._register(commands.onWillExecuteCommand(({ commandId }) => {
			const feature = commandId.startsWith('workbench.action.tasks.') ? 'tasks'
				: commandId.startsWith('workbench.action.debug.') || commandId === 'workbench.view.debug' ? 'debug'
				: commandId.startsWith('testing.') || commandId === 'workbench.view.extension.test' ? 'tests' : undefined;
			if (feature) { rpc.send({ action: 'activate', feature }); }
		}));
	}

	restore(snapshot: ExecutionMessage[]): void {
		const live = new Set(snapshot.map(entry => entry.handle));
		for (const handle of this.registrations.keys()) {
			if (!live.has(handle)) { this.registrations.deleteAndDispose(handle); }
		}
		for (const entry of snapshot) { this.accept(entry); }
	}

	accept(msg: ExecutionMessage): void {
		// Run synchronous registrations immediately. A test state can follow its
		// item diff in the next socket message, before an asynchronous replay.
		void this.dispatch(msg).then(
			value => { if (msg.requestId != null) { this.rpc.reply(msg.requestId, value); } },
			error => {
				if (msg.requestId != null) { this.rpc.reply(msg.requestId, { error: String(error) }); }
				else { this.log.warn('[ExtHost] Execution failed', msg.action, error); }
			}
		);
	}

	private async dispatch(msg: ExecutionMessage): Promise<unknown> {
		const { action, handle } = msg;
		if (this.registrations.has(handle) && action !== 'testController' && action !== 'unregister') { return; }
		switch (action) {
			case 'unregister': this.registrations.deleteAndDispose(handle); break;
			case 'taskProvider': {
				this.owners.set(handle, msg.owner ?? 'sidex.extension');
				const tasks = this.taskService();
				this.registrations.set(handle, toDisposable(() => {
					this.owners.delete(handle);
					void tasks.$unregisterTaskProvider(handle);
				}));
				return tasks.$registerTaskProvider(handle, msg.taskType);
			}
			case 'fetchTasks': return this.taskService().$fetchTasks(msg.filter);
			case 'executeTask': {
				if (!msg.task?.execution) { throw new Error('Task has no executable command'); }
				const task = await this.taskService().$executeTask(msg.task);
				return { id: task.id };
			}
			case 'terminateTask': return this.taskService().$terminateTask(msg.id);
			case 'debugConfig': {
				this.registrations.set(handle, toDisposable(() => this.debug.$unregisterDebugConfigurationProvider(handle)));
				return this.debug.$registerDebugConfigurationProvider(msg.debugType, msg.trigger, msg.provide, msg.resolve, msg.substituted, handle);
			}
			case 'debugFactory': {
				const type = msg.debugType;
				const manager = this.debugService.getAdapterManager();
				this.factories.set(type, handle);
				const registration = manager.registerDebugAdapterFactory([type], this.debug);
				this.registrations.set(handle, toDisposable(() => {
					if (this.factories.get(type) === handle) {
						this.factories.delete(type);
						registration.dispose();
					}
				}));
				break;
			}
			case 'debugConsole': this.debug.$appendDebugConsole(msg.value); break;
			case 'debugRequest': return this.debug.$customDebugAdapterRequest(msg.id, msg.command, msg.args);
			case 'debugBreakpoint': return this.debug.$getDebugProtocolBreakpoint(msg.id, msg.breakpointId);
			case 'debugBreakpoints': {
				const source: string[] = [], functions: string[] = [];
				for (const bp of msg.remove ?? []) { (bp.location ? source : functions).push(bp.id); }
				if (source.length || functions.length) { await this.debug.$unregisterBreakpoints(source, functions, []); }
				const entries = (msg.add ?? []).map((bp: ExecutionMessage) => bp.location ? {
					type: 'sourceMulti', uri: bp.location.uri, lines: [{ ...bp, ...bp.location.range.start }]
				} : { ...bp, type: 'function' });
				return this.debug.$registerBreakpoints(entries);
			}
			case 'debugAdapter':
				if (msg.kind === 'output') { this.debug.$acceptDAMessage(msg.adapterId, convertToVSCPaths(msg.message, true)); }
				if (msg.kind === 'error') { this.debug.$acceptDAError(msg.adapterId, 'Debug adapter', msg.error, ''); }
				if (msg.kind === 'exit') { this.debug.$acceptDAExit(msg.adapterId, msg.code, ''); }
				break;
			case 'testController': {
				const tests = this.testService();
				if (!this.registrations.has(handle)) {
					this.registrations.set(handle, toDisposable(() => tests.remove(msg.id)));
				}
				tests.update(msg);
				break;
			}
			case 'testStart': case 'testCoverage': case 'testOutput': case 'testState': case 'testEnd': case 'testRetire': case 'requestTests':
				return this.testService().event(msg);
		}
		return undefined;
	}

	private testService(): ExtensionTestBridge {
		return this.tests ??= this._register(new ExtensionTestBridge(this.instantiation, this.rpc, this.call.bind(this)));
	}

	private taskService(): MainThreadTask {
		if (this.tasks) { return this.tasks; }
		const notify = (kind: string, dto: object) => this.rpc.send({ ...dto, action: 'taskEvent', kind });
		const proxy = {
			$provideTasks: async (handle: number) => {
				const identifier = this.owners.get(handle);
				const tasks = await this.call({ action: 'provideTasks', handle });
				return { tasks, extension: { identifier: { value: identifier }, name: identifier, extensionLocation: URI.file('/') } };
			},
			$resolveTask: (handle: number, task: object) => this.call({ action: 'resolveTask', handle, task }),
			$onDidStartTask: (dto: object, terminalId: number, resolvedDefinition: object) => notify('start', { ...dto, terminalId, resolvedDefinition }),
			$onDidStartTaskProcess: (dto: object) => notify('processStarted', dto),
			$onDidEndTaskProcess: (dto: object) => notify('processEnded', dto),
			$OnDidEndTask: (dto: object) => notify('end', dto),
			$onDidStartTaskProblemMatchers: (dto: object) => notify('matchStart', dto),
			$onDidEndTaskProblemMatchers: (dto: object) => notify('matchEnd', dto),
		};
		return this.tasks = this._register(this.instantiation.createInstance(MainThreadTask, proxyContext(proxy)));
	}

	private async call(params: ExecutionMessage, token?: CancellationToken, timeoutMs = 120000): Promise<unknown> {
		const operationId = ++this.operationId;
		const cancel = token?.onCancellationRequested(() => this.rpc.send({ action: 'cancel', operationId }));
		try { return await this.rpc.request({ ...params, operationId }, timeoutMs); }
		catch (error) { this.rpc.send({ action: 'cancel', operationId }); throw error; }
		finally { cancel?.dispose(); }
	}

	private debugProxy() {
		const notify = (kind: string, session?: object, extra?: object) => this.rpc.send({ action: 'debugSession', session, kind, ...extra });
		const config = (method: string, handle: number, folder: URI, token: CancellationToken, config?: object) =>
			this.call({ action: 'debugConfig', method, handle, folder, config }, token);
		return {
			$acceptBreakpointsDelta: (delta: object) => this.rpc.send({ action: 'breakpointDelta', ...delta }),
			$acceptDebugSessionStarted: (s: object) => notify('start', s),
			$acceptDebugSessionTerminated: (s: object) => notify('end', s),
			$acceptDebugSessionActiveChanged: (s: object) => notify('focus', s),
			$acceptDebugSessionNameChanged: (s: object, name: string) => notify('name', s, { name }),
			$acceptDebugSessionCustomEvent: (s: object, event: object) => notify('custom', s, { event }),
			// Stack focus is sent by TauriExtensionHostContribution with the session
			// payload, including on hosts that do not support adapter registration.
			$acceptStackFrameFocus: () => {},
			$provideDebugConfigurations: (h: number, f: URI, t: CancellationToken) => config('provide', h, f, t),
			$resolveDebugConfiguration: (h: number, f: URI, c: object, t: CancellationToken) => config('resolve', h, f, t, c),
			$resolveDebugConfigurationWithSubstitutedVariables: (h: number, f: URI, c: object, t: CancellationToken) => config('substituted', h, f, t, c),
			$substituteVariables: (_folder: unknown, config: object) => config,
			$runInTerminal: async (args: DebugProtocol.RunInTerminalRequestArguments) => {
				if (args.kind === 'external' || args.argsCanBeInterpretedByShell || !args.args[0]) { throw new Error('Expected integrated terminal and argument array'); }
				const terminals = this.instantiation.invokeFunction(accessor => accessor.get(ITerminalService));
				const instance = await terminals.createTerminal({ config: { name: args.title, executable: args.args[0], args: args.args.slice(1), cwd: args.cwd, env: args.env } });
				terminals.setActiveInstance(instance);
				await terminals.revealTerminal(instance);
				return undefined;
			},
			$startDASession: (id: number, session: IDebugSessionFullDto) => this.startAdapter(id, session),
			$sendDAMessage: (adapterId: number, raw: DebugProtocol.ProtocolMessage) => {
				const message = convertToDAPaths(raw, false);
				this.rpc.send({ action: 'debugAdapter', adapterId, kind: 'input', message });
				this.nativeAdapters.get(adapterId)?.sendMessage(message);
			},
			$stopDASession: (adapterId: number) => {
				this.nativeAdapters.deleteAndDispose(adapterId);
				return this.call({ action: 'debugAdapter', adapterId, kind: 'stop' });
			}
		};
	}

	private async startAdapter(adapterId: number, session: IDebugSessionFullDto): Promise<void> {
		const handle = this.factories.get(session.type);
		if (!handle) { throw new Error('Debug adapter was unregistered'); }
		const descriptor = await this.call({ action: 'debugDescriptor', handle, adapterId, session }) as ExecutionMessage;
		if (descriptor.kind !== 'executable') { return; }
		const adapter = new TauriExecutableDebugAdapter({ type: 'executable', command: descriptor.command, args: descriptor.args, options: descriptor.options }, session.type);
		this.nativeAdapters.set(adapterId, adapter);
		adapter.onMessage(message => {
			this.rpc.send({ action: 'debugAdapter', adapterId, kind: 'output', message });
			this.debug.$acceptDAMessage(adapterId, convertToVSCPaths(message, true));
		});
		adapter.onError(error => this.debug.$acceptDAError(adapterId, error.name, error.message, error.stack ?? ''));
		adapter.onExit(code => {
			this.rpc.send({ action: 'debugAdapter', adapterId, kind: 'exit', code });
			this.debug.$acceptDAExit(adapterId, code ?? 0, '');
		});
		try { await adapter.startSession(); }
		catch (error) {
			this.nativeAdapters.deleteAndDispose(adapterId);
			this.rpc.send({ action: 'debugAdapter', adapterId, kind: 'stop' });
			throw error;
		}
	}
}
