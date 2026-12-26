import { Disposable, DisposableMap, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { isWindows } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { MenuId, MenuRegistry } from '../../../../platform/actions/common/actions.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import type { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import type { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { Extensions, type IOutputChannelRegistry, type IOutputService } from '../../../services/output/common/output.js';
import type { ITerminalGroupService, ITerminalInstance, ITerminalService } from '../../terminal/browser/terminal.js';
import type { ITaskService } from '../../tasks/common/taskService.js';
import {
	ContributedTask, KeyedTaskIdentifier, PresentationOptions, RunOptions, RuntimeType, TaskScope,
	type CommandString, type ITaskIdentifier, type IPresentationOptions,
} from '../../tasks/common/tasks.js';

interface Execution {
	process?: string;
	commandLine?: string;
	command?: CommandString;
	args?: CommandString[];
	options?: { executable?: string; shellArgs?: string[]; cwd?: string; env?: Record<string, string> };
}
interface TaskLaunch {
	executionId: string;
	name: string;
	execution: Execution;
	cwd?: string;
	reveal?: number;
	focus?: boolean;
}
interface TaskDescription {
	name: string;
	source: string;
	execution?: Execution;
	definition: ITaskIdentifier;
	presentationOptions?: Partial<IPresentationOptions>;
	problemMatchers?: string[];
	isBackground?: boolean;
	scope?: { uri: URI };
}

function value(arg: CommandString) {
	return typeof arg === 'string' ? arg : arg.value;
}

function launchConfig({ execution, cwd, name }: TaskLaunch) {
	const { options, process, commandLine, command, args = [] } = execution;
	const base = { name, cwd, env: options?.env, type: 'Task' as const, isFeatureTerminal: true, isTransient: true, waitOnExit: true };
	if (process) {
		return { ...base, executable: process, args: args.map(value) };
	}
	const executable = options?.executable ?? (isWindows ? 'powershell.exe' : '/bin/sh');
	const powershell = /(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(executable);
	const cmd = /(?:^|[\\/])cmd(?:\.exe)?$/i.test(executable);
	const shellArgs = options?.shellArgs ?? (powershell ? ['-NoProfile', '-Command'] : cmd ? ['/d', '/c'] : ['-c']);
	if (!commandLine && !command) { throw new Error('Task has no executable'); }
	const quote = (arg: CommandString) => {
		const str = value(arg);
		if (cmd) { return '"' + str.replace(/"/g, '""') + '"'; }
		return "'" + str.replace(/'/g, powershell ? "''" : "'\"'\"'") + "'";
	};
	// A raw commandLine is shell syntax. The command + args overload is a
	// vector of literal arguments; do not interpolate its values as shell code.
	const line = commandLine ?? (powershell ? '& ' : '') + [command!, ...args].map(quote).join(' ');
	return { ...base, executable, args: [...shellArgs, line] };
}

export class TauriTasks extends Disposable {
	private readonly providers = this._register(new DisposableMap<string, DisposableStore>());
	private readonly running = this._register(new DisposableMap<string, ITerminalInstance>());
	private readonly channels = this._register(new DisposableMap<string>());
	constructor(
		private readonly terminals: ITerminalService,
		private readonly groups: ITerminalGroupService,
		private readonly trust: IWorkspaceTrustManagementService,
		private readonly workspace: IWorkspaceContextService,
		private readonly output: IOutputService,
		private readonly tasks: ITaskService,
		private readonly request: (type: string, params: Record<string, unknown>) => Promise<any>,
		private readonly exit: (executionId: string, exitCode?: number) => void,
	) {
		super();
		this._register(trust.onDidChangeTrust(trusted => {
			if (!trusted) { this.running.clearAndDisposeAll(); }
		}));
	}

	reset(): void {
		this.providers.clearAndDisposeAll();
		this.running.clearAndDisposeAll();
	}

	async execute(msg: TaskLaunch): Promise<number> {
		if (!this.trust.isWorkspaceTrusted()) { throw new Error('Tasks require a trusted workspace'); }
		const terminal = await this.terminals.createTerminal({ config: launchConfig(msg) });
		if (!this.trust.isWorkspaceTrusted()) {
			terminal.dispose();
			throw new Error('Workspace trust was revoked');
		}
		const { executionId } = msg;
		this.running.set(executionId, terminal);
		if (!msg.reveal || msg.reveal === 1 || msg.focus) {
			this.terminals.setActiveInstance(terminal);
			void this.groups.showPanel(!!msg.focus);
		}
		return new Promise<number>((resolve, reject) => {
			const listeners = new DisposableStore();
			let started = false;
			const ready = () => {
				if (started || terminal.processId === undefined) { return; }
				started = true;
				clearTimeout(timer);
				resolve(terminal.processId);
			};
			const finish = (result?: number | { message: string }) => {
				clearTimeout(timer);
				listeners.dispose();
				this.running.deleteAndLeak(executionId);
				if (!started) {
					reject(new Error(typeof result === 'object' ? result.message : 'Task failed to start'));
					return;
				}
				if (msg.reveal === 2 && typeof result === 'number' && result !== 0) {
					this.terminals.setActiveInstance(terminal);
					void this.groups.showPanel(false);
				}
				this.exit(executionId, typeof result === 'number' ? result : undefined);
			};
			const timer = setTimeout(() => {
				finish({ message: 'Task process did not start in time' });
				terminal.dispose();
			}, 25000);
			listeners.add(terminal.onProcessIdReady(ready));
			listeners.add(terminal.onExit(finish));
			listeners.add(terminal.onDisposed(() => finish()));
			ready();
		});
	}

	terminate(id: string): void {
		this.running.deleteAndDispose(id);
	}

	append(name: string, data: string, reveal?: number): void {
		const id = 'sidex-task-output-' + name;
		if (!this.channels.has(id)) {
			const registry = Registry.as<IOutputChannelRegistry>(Extensions.OutputChannels);
			registry.registerChannel({ id, label: name, log: false });
			this.channels.set(id, toDisposable(() => registry.removeChannel(id)));
			if (reveal !== 3) { void this.output.showChannel(id, true); }
		}
		this.output.getChannel(id)?.append(data);
	}

	unregister(type: string): void {
		this.providers.deleteAndDispose(type);
	}

	register(type: string): void {
		if (!type || this.providers.has(type)) { return; }
		const registrations = new DisposableStore();
		const id = 'sidex.tasks.run.' + type;
		const run = () => {
			if (!this.trust.isWorkspaceTrusted()) { throw new Error('Tasks require a trusted workspace'); }
			return this.request('runProvidedTask', { taskType: type });
		};
		// Keep custom pseudoterminal callbacks in the extension process.
		registrations.add(CommandsRegistry.registerCommand(id, run));
		registrations.add(MenuRegistry.appendMenuItem(MenuId.CommandPalette, {
			command: { id, title: 'Tasks: Run ' + type + ' Extension Task' },
		}));

		const query = async (definition?: ITaskIdentifier, name?: string): Promise<ContributedTask[]> => {
			if (!this.trust.isWorkspaceTrusted()) { return []; }
			const descriptions: TaskDescription[] = await this.request('getProvidedTasks', { taskType: type, definition, name });
			return descriptions.flatMap(task => {
				const exec = task.execution;
				if (!exec || !(exec.process || exec.command || exec.commandLine)) { return []; }
				const folder = task.scope?.uri
					? this.workspace.getWorkspaceFolder(URI.revive(task.scope.uri)) ?? undefined
					: this.workspace.getWorkspace().folders[0];
				const key = KeyedTaskIdentifier.create(task.definition);
				const label = task.source + ': ' + task.name;
				const options = exec.options;
				return [new ContributedTask(
					type + '.' + key._key,
					{ kind: 'extension', label: task.source, extension: type, scope: folder ? TaskScope.Folder : TaskScope.Global, workspaceFolder: folder },
					label, type, key,
					{
						runtime: exec.process ? RuntimeType.Process : RuntimeType.Shell,
						name: exec.process ?? exec.commandLine ?? exec.command,
						args: exec.args,
						options: {
							cwd: options?.cwd, env: options?.env,
							shell: options?.executable ? { executable: options.executable, args: options.shellArgs } : undefined,
						},
						presentation: { ...PresentationOptions.defaults, ...task.presentationOptions },
					},
					!!task.problemMatchers?.length, RunOptions.defaults,
					{ name: task.name, identifier: label, isBackground: !!task.isBackground, problemMatchers: task.problemMatchers ?? [] },
				)];
			});
		};
		registrations.add(this.tasks.registerTaskProvider({
			provideTasks: async () => ({ tasks: await query() }),
			resolveTask: async task => (await query(task.configures, task.configurationProperties.name))[0],
		}, type));
		this.providers.set(type, registrations);
	}
}
