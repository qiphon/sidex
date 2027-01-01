/*---------------------------------------------------------------------------------------------
 * SideX desktop terminal bridge. Keep PTY objects in their owning extension process.
 *--------------------------------------------------------------------------------------------*/
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableMap, DisposableStore, MutableDisposable, type IDisposable } from '../../../../base/common/lifecycle.js';
import { TerminalCapability, type ICommandDetectionCapability, type ICwdDetectionCapability } from '../../../../platform/terminal/common/capabilities/capabilities.js';
import type { ITerminalChildProcess, IProcessReadyEvent } from '../../../../platform/terminal/common/terminal.js';
import type { ITerminalInstance, ITerminalService } from '../../terminal/browser/terminal.js';

type Send = (event: Record<string, unknown>) => void;
type PtyMessage = { type: string; terminalId: string; code?: number; data?: string };

export class DesktopTerminalBridge extends Disposable {
	private readonly _listeners = this._register(new DisposableMap<ITerminalInstance>());
	private readonly _ids = new Map<ITerminalInstance, string>();
	private readonly _ptys = new Map<string, (message: PtyMessage) => void>();

	constructor(private readonly terminals: ITerminalService, private readonly windowId: string, private readonly send: Send) {
		super();
		const observe = (instance: ITerminalInstance) => {
			if (!instance.shellLaunchConfig.isExtensionOwnedTerminal && !instance.shellLaunchConfig.hideFromUser) {
				this.track(instance, 'local-' + windowId + '-' + instance.instanceId);
			}
		};
		terminals.instances.forEach(observe);
		this._register(terminals.onDidCreateInstance(observe));
		this._register(terminals.onDidChangeActiveInstance(instance => {
			const terminalId = instance && this._ids.get(instance);
			if (terminalId) { send({ terminalId, action: 'active' }); }
		}));
	}

	instance(terminalId: string): ITerminalInstance | undefined {
		for (const [instance, id] of this._ids) {
			if (id === terminalId) { return instance; }
		}
		return undefined;
	}

	track(instance: ITerminalInstance, terminalId: string): void {
		if (this._ids.has(instance)) { return; }
		this._ids.set(instance, terminalId);
		const listeners = new DisposableStore();
		this._listeners.set(instance, listeners);
		const send = (action: string, fields: Record<string, unknown> = {}) => this.send({ terminalId, action, ...fields });
		const created = () => send('created', { name: instance.title, pid: instance.processId });
		created();
		if (!instance.processId) { listeners.add(Event.once(instance.onProcessIdReady)(created)); }
		listeners.add(Event.once(instance.onDidInputData)(() => send('interaction')));
		let code: number | undefined;
		listeners.add(instance.onExit(exit => { code = typeof exit === 'number' ? exit : undefined; }));
		listeners.add(instance.onDisposed(() => {
			send('closed', { code, reason: instance.exitReason });
			this._ids.delete(instance);
			this._listeners.deleteAndDispose(instance);
		}));
		const cwdListener = listeners.add(new MutableDisposable<IDisposable>());
		const commands = listeners.add(new MutableDisposable<DisposableStore>());
		const onCwd = (cap: ICwdDetectionCapability) => {
			cwdListener.value = cap.onDidChangeCwd(cwd => send('integration', { cwd }));
		};
		const onCommands = (cap: ICommandDetectionCapability) => {
			send('integration', { cwd: cap.cwd });
			const group = new DisposableStore();
			commands.value = group;
			const stream = group.add(new MutableDisposable<IDisposable>());
			let active: unknown;
			group.add(cap.onCommandExecuted(command => {
				if (command === active) { return; }
				active = command;
				send('start', {
					command: command.command, cwd: command.cwd, isTrusted: command.isTrusted,
					confidence: command.commandLineConfidence === 'high' ? 2 : command.commandLineConfidence === 'medium' ? 1 : 0
				});
				stream.value = instance.onData(data => send('data', { data }));
			}));
			group.add(cap.onCommandFinished(command => {
				active = undefined;
				stream.clear();
				send('end', { code: command.exitCode });
			}));
		};
		const caps = instance.capabilities;
		const cwd = caps.get(TerminalCapability.CwdDetection);
		const detection = caps.get(TerminalCapability.CommandDetection);
		if (cwd) { onCwd(cwd); }
		if (detection) { onCommands(detection); }
		listeners.add(caps.onDidAddCwdDetectionCapability(onCwd));
		listeners.add(caps.onDidAddCommandDetectionCapability(onCommands));
		if (instance === this.terminals.activeInstance) { send('active'); }
	}

	ptyMessage(message: PtyMessage): void {
		this._ptys.get(message.terminalId)?.(message);
	}

	createPty(terminalId: string, columns: number, rows: number): ITerminalChildProcess {
		const send = (action: string, fields: Record<string, unknown> = {}) => this.send({ terminalId, action, ...fields });
		const data = new Emitter<string>();
		const ready = new Emitter<IProcessReadyEvent>();
		const exit = new Emitter<number | undefined>();
		const close = () => {
			if (!this._ptys.delete(terminalId)) { return; }
			send('closed');
			data.dispose();
			ready.dispose();
			exit.dispose();
		};
		this._ptys.set(terminalId, msg => {
			if (msg.type === 'terminalPtyData' && typeof msg.data === 'string') { data.fire(msg.data); }
			if (msg.type === 'terminalPtyExit') { exit.fire(msg.code); }
		});

		return {
			id: 0, shouldPersist: false, onProcessData: data.event, onProcessReady: ready.event,
			onProcessExit: exit.event, onDidChangeProperty: Event.None,
			start: async () => {
				ready.fire({ pid: -1, cwd: '', windowsPty: undefined });
				send('open', { columns, rows });
				return undefined;
			},
			input: text => send('input', { data: text }),
			processBinary: async text => send('input', { data: text }),
			resize: (columns, rows) => send('resize', { columns, rows }),
			shutdown: close,
			getInitialCwd: async () => '', getCwd: async () => '',
			clearBuffer() {}, acknowledgeDataEvent() {}, sendSignal() {},
			async setUnicodeVersion() {}, async updateProperty() {},
			async refreshProperty() { throw new Error('Extension terminals do not expose native process properties'); }
		};
	}

	override dispose(): void {
		for (const accept of [...this._ptys.values()]) { accept({ type: 'terminalPtyExit', terminalId: '' }); }
		this._ptys.clear();
		this._ids.clear();
		super.dispose();
	}
}
