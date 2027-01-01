/*---------------------------------------------------------------------------------------------
 *  SideX — Tauri-based VSCode port
 *  Entry point. Globals set by inline script in index.html.
 *--------------------------------------------------------------------------------------------*/

import { resolveDesktopSession, type CliLaunch, type StartupRequest } from './desktop-session.js';
import { loadNlsMessages, type NlsEntry } from './nls-loader.js';
import { installErrorListeners, runtimeErrors } from './runtime-errors.js';
import { startupEvent, startupSpan } from './startup-log.js';
import { URI, UriComponents } from './vs/base/common/uri.js';
import { setTimeout0 } from './vs/base/common/platform.js';
import { Event, Emitter } from './vs/base/common/event.js';
import type { IURLCallbackProvider } from './vs/workbench/services/url/browser/urlService.js';

installErrorListeners(window);

async function sidexOpenFolder() {
	try {
		const { open } = await import('@tauri-apps/plugin-dialog');
		const selected = await open({ directory: true, multiple: false });
		if (selected && typeof selected === 'string') {
			navigateToFolder(URI.file(selected).toString());
		}
	} catch (e) {
		console.error('[SideX] Failed to open folder picker:', e);
	}
}
(window as any).__sidex_openFolder = sidexOpenFolder;

/**
 * Tauri-specific URL callback provider.
 * Listens for deep-link events from the Rust side (sidex:// URIs) and
 * forwards them to the workbench URL service, enabling OAuth flows.
 */
class TauriURLCallbackProvider implements IURLCallbackProvider {
	private readonly _onCallback = new Emitter<URI>();
	readonly onCallback: Event<URI> = this._onCallback.event;

	constructor() {
		window.addEventListener('sidex-deep-link', ((e: CustomEvent) => {
			const uriStr = e.detail as string;
			if (typeof uriStr === 'string') {
				const uri = URI.parse(uriStr);
				this._onCallback.fire(uri);
			}
		}) as EventListener);
	}

	create(options?: Partial<UriComponents>): URI {
		// Build a URI from the provided components. When this URI is opened
		// by the OS (via the browser redirecting to sidex://...), the deep-link
		// plugin will deliver it back to us through the sidex-deep-link event.
		return URI.from({
			scheme: options?.scheme ?? 'sidex',
			authority: options?.authority ?? '',
			path: options?.path ?? '',
			query: options?.query ?? '',
			fragment: options?.fragment ?? ''
		});
	}
}

function navigateToFolder(folderUri: string) {
	const url = new URL(window.location.href);
	url.searchParams.delete('workspace');
	url.searchParams.set('folder', folderUri);
	window.location.href = url.toString();
}

function navigateToWorkspace(workspaceUri: string) {
	const url = new URL(window.location.href);
	url.searchParams.delete('folder');
	url.searchParams.set('workspace', workspaceUri);
	window.location.href = url.toString();
}

async function startDesktopSession(urlParams: URLSearchParams) {
	let request: StartupRequest = null;
	let desktopInvoke: typeof import('@tauri-apps/api/core').invoke | undefined;
	if ((globalThis as any).__TAURI_INTERNALS__) {
		try {
			({ invoke: desktopInvoke } = await import('@tauri-apps/api/core'));
			request = await desktopInvoke<StartupRequest>('take_cli_launch');
		} catch (error) {
			console.warn('[SideX-CLI] Could not obtain launch request', error);
		}
	}
	return resolveDesktopSession(urlParams, request, desktopInvoke);
}

async function boot() {
	startupEvent('frontend-entry', 'ready', performance.now());
	const bootTrace = startupSpan('frontend-boot');
	try {
	// Resolve the CLI request once, in parallel with the independent workbench imports.
	const urlParams = new URLSearchParams(window.location.search);
	const sessionPromise = startDesktopSession(urlParams);

	const nlsTrace = startupSpan('nls');
	const menuEntries = await loadNlsMessages().then(entries => { nlsTrace.ready(); return entries; }, error => { nlsTrace.failed(); throw error; });

	const modulesTrace = startupSpan('workbench-modules');
	const [{ create, commands }, bridge] = await Promise.all([
		import('./vs/workbench/browser/web.factory.js'),
		(globalThis as any).__SIDEX_TAURI__ ? import('./vs/platform/sidex/common/sidexServices.js') : undefined,
		import('./vs/workbench/browser/actions/shellCommand.contribution.js'),
		import('./vs/workbench/browser/web.main.js'),
		import('./vs/workbench/workbench.core.main.js').then(async () => {
			// Fetch all stages up front, but let the WebView handle events
			// between ordered batches of synchronous registrations.
			await new Promise<void>(setTimeout0);
			await import('./vs/workbench/workbench.views.main.js');
			await new Promise<void>(setTimeout0);
			await Promise.all([
				import('./vs/workbench/workbench.common.main.js'),
				import('./vs/workbench/browser/parts/dialogs/dialog.web.contribution.js'),
				import('./vs/workbench/workbench.web.main.js')
			]);
		})
	]).then(result => { modulesTrace.ready(); return result; }, error => { modulesTrace.failed(); throw error; });

	// SideX Rust bridge initialization — make services available before workbench creation
	if (bridge) {
		const bridgeTrace = startupSpan('rust-bridge');
		try {
		const {
			SideXEditorBridge,
			SideXSyntaxService,
			SideXGitService,
			SideXSearchService,
			SideXSettingsService,
			SideXThemeService,
			SideXExtensionService,
			SideXKeymapService,
			SideXFileSystemProvider
		} = bridge;

		(globalThis as any).__SIDEX_SERVICES__ = {
			editor: SideXEditorBridge.getInstance(),
			syntax: new SideXSyntaxService(),
			git: new SideXGitService(),
			search: new SideXSearchService(),
			settings: new SideXSettingsService(),
			theme: new SideXThemeService(),
			extensions: new SideXExtensionService(),
			keymap: new SideXKeymapService(),
			fileSystem: new SideXFileSystemProvider()
		};

		console.log('[SideX] Rust bridge services initialized');
		bridgeTrace.ready();
		} catch (error) { bridgeTrace.failed(); throw error; }
	}

	setupMenuActions(commands.executeCommand);

	if (document.readyState === 'loading') {
		await new Promise<void>(r => window.addEventListener('DOMContentLoaded', () => r()));
	}

	const session = await sessionPromise;
	let cliLaunch = session.pending;
	const folderParam = session.target?.kind === 'folder' ? session.target.uri : null;
	const workspaceParam = session.target?.kind === 'workspace' ? session.target.uri : null;
	if (session.target && urlParams.get(session.target.kind) !== session.target.uri) {
		const location = new URL(window.location.href);
		location.searchParams.delete('workspace');
		location.searchParams.delete('folder');
		location.searchParams.set(session.target.kind, session.target.uri);
		try {
			window.history.replaceState(window.history.state, '', location);
		} catch (error) {
			// Some packaged WebKit custom-scheme origins reject History API changes.
			console.warn('[SideX-CLI] History update failed; opening project by navigation', error);
			window.location.replace(location.toString());
			return;
		}
	}

	let workspace: any = undefined;
	if (workspaceParam) {
		workspace = { workspaceUri: URI.parse(workspaceParam) };
	} else if (folderParam) {
		const parsed = URI.parse(folderParam);
		if (parsed.scheme === 'file' || parsed.scheme === 'vscode-remote' || parsed.scheme === 'vscode-vfs') {
			workspace = { folderUri: parsed };
		}
	}

	// Create the URL callback provider for OAuth deep links
	const urlCallbackProvider = new TauriURLCallbackProvider();

	const options: any = {
		...(session.profile ? { profile: { name: session.profile } } : {}),
		urlCallbackProvider,
		initialColorTheme: {
			themeType: 'dark'
		},

		additionalTrustedDomains: ['https://github.com', 'https://*.github.com', 'https://*.githubusercontent.com'],

		// The workspace provider tells VSCode what folder/workspace to open
		workspaceProvider: {
			workspace,
			trusted: true,
			open: async (_workspace: any, _options: any) => {
				// When VSCode asks to open a new workspace, reload with the folder param
				if (_workspace && 'folderUri' in _workspace) {
					navigateToFolder(_workspace.folderUri.toString());
				} else if (_workspace && 'workspaceUri' in _workspace) {
					navigateToWorkspace(_workspace.workspaceUri.toString());
				} else if (!_workspace && _options?.reuse) {
					// An explicit Close Folder must bypass automatic restoration.
					navigateToFolder('');
				}
				return true;
			}
		},
		windowIndicator: {
			label: folderParam ? decodeURIComponent(folderParam.split('/').pop() || 'SideX') : 'SideX',
			tooltip: 'SideX — Tauri Code Editor',
			command: undefined
		},
		productConfiguration: {
			nameShort: 'SideX',
			nameLong: 'SideX',
			applicationName: 'sidex',
			dataFolderName: '.sidex',
			version: '1.110.0',
			linkProtectionTrustedDomains: ['https://github.com', 'https://*.github.com', 'https://*.githubusercontent.com']
		},
		settingsSyncOptions: {
			enabled: false
		},
		additionalBuiltinExtensions: [],
		configurationDefaults: {
			'workbench.startupEditor': 'welcomePage',
			...(session.newWindow ? { 'workbench.editor.restoreEditors': false } : {}),
			'workbench.enableExperiments': false,
			'workbench.iconTheme': 'vs-seti',
			'workbench.colorTheme': 'Dark Modern',
			'editor.definitionLinkOpensInPeek': true,
			'editor.peekWidgetDefaultFocus': 'editor',
			'editor.experimentalGpuAcceleration': 'auto',
			'workbench.productIconTheme': 'Default',
			'workbench.editor.showTabs': 'multiple',
			'workbench.editor.enablePreview': false,
			'workbench.editor.tabCloseButton': 'right',
			'window.menuBarVisibility': navigator.userAgent.includes('Mac') ? 'hidden' : 'classic',
			'window.titleBarStyle': 'custom',
			'window.commandCenter': true,
			'scm.defaultViewMode': 'list',
			'telemetry.telemetryLevel': 'off',
			'update.mode': 'none',
			'update.showReleaseNotes': false,
			'extensions.autoUpdate': false,
			'extensions.autoCheckUpdates': false,
			'extensions.autoRestart': true,
			'workbench.settings.enableNaturalLanguageSearch': false,
			'chat.editor.enabled': false,
			'chat.commandCenter.enabled': false,
			'editor.bracketPairColorization.enabled': true,
			'editor.guides.bracketPairs': 'active',
			'editor.linkedEditing': true,
			'editor.suggest.showStatusBar': true,
			'editor.inlineSuggest.enabled': true,
			'editor.stickyScroll.enabled': true,
			'editor.minimap.enabled': false,
			'terminal.integrated.defaultProfile.osx': 'zsh',
			'terminal.integrated.defaultProfile.linux': 'bash',
			'terminal.integrated.profiles.osx': {
				zsh: { path: 'zsh', args: ['-l'] },
				bash: { path: 'bash', args: ['-l'], icon: 'terminal-bash' },
				fish: { path: 'fish', args: ['-l'] },
				tmux: { path: 'tmux', icon: 'terminal-tmux' },
				pwsh: { path: 'pwsh', icon: 'terminal-powershell' }
			},
			'terminal.integrated.profiles.linux': {
				bash: { path: 'bash', args: ['-l'], icon: 'terminal-bash' },
				zsh: { path: 'zsh', args: ['-l'] },
				fish: { path: 'fish', args: ['-l'] },
				tmux: { path: 'tmux', icon: 'terminal-tmux' },
				pwsh: { path: 'pwsh', icon: 'terminal-powershell' }
			},
			'terminal.integrated.enablePersistentSessions': true,
			'editor.formatOnPaste': false,
			'editor.renderWhitespace': 'selection',
			'editor.smoothScrolling': false,
			'editor.cursorBlinking': 'smooth',
			'editor.cursorSmoothCaretAnimation': 'off',
			'editor.mouseWheelZoom': true,
			'editor.wordWrap': 'off',
			'editor.suggest.preview': true,
			'editor.parameterHints.enabled': true,
			'editor.hover.enabled': true,
			'editor.folding': true,
			'editor.foldingImportsByDefault': true,
			'editor.showFoldingControls': 'mouseover',
			'editor.glyphMargin': true,
			'editor.lightbulb.enabled': 'on',
			'editor.colorDecorators': true,
			'editor.renderLineHighlight': 'all',
			'editor.matchBrackets': 'always',
			'editor.occurrencesHighlight': 'singleFile',
			'workbench.editor.highlightModifiedTabs': true,
			'workbench.tree.renderIndentGuides': 'always',
			'security.workspace.trust.startupPrompt': 'never',
			'security.workspace.trust.banner': 'never',
			'security.workspace.trust.enabled': false
		}
	};

	const workbenchContainer = document.getElementById('workbench');
	if (workbenchContainer) {
		create(workbenchContainer, options);
	} else {
		create(document.body, options);
	}
	if ((globalThis as any).__SIDEX_TAURI__) {
		const { invoke } = await import('@tauri-apps/api/core');
		const { listen } = await import('@tauri-apps/api/event');
		const dispatch = async (request: CliLaunch): Promise<boolean> => {
			console.info('[SideX-CLI] Received launch request', { directory: request.isDirectory, add: request.add });
			if (request.error) { throw new Error(request.error); }
			if (request.isDirectory) {
				if (request.add) {
					return (await commands.executeCommand('sidex.cli.addFolder', request.path)) === true;
				} else {
					const folder = URI.file(request.path).toString();
					if (new URLSearchParams(window.location.search).get('folder') === folder) { return true; }
					navigateToFolder(folder);
					return false; // keep remaining requests queued for the next page
				}
			} else if (request.mode === 'diff' || request.mode === 'merge' || request.waitId) {
				await commands.executeCommand('sidex.cli.openEditor', request);
			} else {
				const selection = request.line ? { startLineNumber: request.line, startColumn: request.column ?? 1 } : undefined;
				await commands.executeCommand('_workbench.open', URI.file(request.path), [undefined, { selection, pinned: true }]);
			}
			return true;
		};
		const dispatchSafely = async (request: CliLaunch): Promise<boolean> => {
			try { return await dispatch(request); }
			catch (error) {
				console.error('[SideX-CLI] Opening launch target failed', error);
				if (request.waitId) {
					await invoke('finish_cli_wait', { waitId: request.waitId, success: false });
				}
				await commands.executeCommand('sidex.cli.showError', String(error));
				return true; // one failed target must not block other queued requests
			}
		};
		let draining = false;
		let notified = false;
		let navigating = false;
		const drain = async () => {
			if (navigating) { return; }
			if (draining) { notified = true; return; }
			draining = true;
			notified = false;
			try {
				if (cliLaunch) {
					const request = cliLaunch;
					cliLaunch = undefined;
					if (!await dispatchSafely(request)) { navigating = true; return; }
				}
				let request: CliLaunch | null;
				while ((request = await invoke<CliLaunch | null>('take_cli_launch'))) {
				if (!await dispatchSafely(request)) { navigating = true; break; }
				}
			} catch (error) { console.error('[SideX-CLI] Opening launch target failed', error); }
			finally { draining = false; if (notified && !navigating) { void drain(); } }
		};
		await listen('sidex-cli-launch', () => { void drain(); });
		void drain();
	}

	setupTauriExternalOpener();
	setupWindowStateSave();
	setupNativeWindowDragging();
	setupTauriFolderDrop();
	if (menuEntries) { void updateNativeMenuLabels(menuEntries); }

	console.log(
		'[SideX] Workbench created' + (folderParam ? ` (folder: ${folderParam})` : ' (no folder)'),
		'workspace:',
		workspace
	);
	bootTrace.ready();
	} catch (error) { bootTrace.failed(); throw error; }
}

function setupTauriFolderDrop() {
	if (!(globalThis as any).__SIDEX_TAURI__) {
		return;
	}

	Promise.all([
		import('@tauri-apps/api/webview'),
		import('@tauri-apps/api/core'),
		import('@tauri-apps/api/event'),
		import('./vs/base/common/uri.js')
	])
		.then(async ([webview, { invoke }, { listen }, { URI }]) => {
			let unlisten: (() => void) | null = null;
			let filePreviewUnlisten: (() => void) | null = null;

			await listen<string>('sidex-open-file-preview', async (event) => {
				const filePath = event.payload;
				console.log('[SideX] Open file preview:', filePath);
				try {
					const commandService = (window as any).__sidex_commandService;
					if (commandService) {
						const uri = URI.file(filePath);
						await commandService.executeCommand('vscode.open', uri.toString());
					} else {
						console.error('[SideX] Command service not ready');
					}
				} catch (e) {
					console.error('[SideX] Failed to open file preview:', e);
				}
			}).then((unlistenFn) => {
				filePreviewUnlisten = unlistenFn;
			}).catch((e) => {
				console.error('[SideX] Failed to listen for file preview events:', e);
			});

			webview.getCurrentWebview().onDragDropEvent(async (event) => {
				const payload = event.payload;
				console.log('[SideX] DragDropEvent:', payload?.type);
				if (payload?.type !== 'drop') {
					return;
				}

				const paths = payload.paths;
				if (!paths || !Array.isArray(paths) || paths.length === 0) {
					console.warn('[SideX] No paths in drop event');
					return;
				}

				const droppedPath = paths.find((path) => typeof path === 'string');
				if (!droppedPath) {
					console.warn('[SideX] No valid string path found');
					return;
				}

				console.log('[SideX] Processing dropped path:', droppedPath);

				try {
					const stat = await invoke<{ is_dir: boolean }>('stat', { path: droppedPath });
					console.log('[SideX] Stat result:', stat);
					if (stat?.is_dir) {
						console.log('[SideX] Navigating to folder:', droppedPath);
						navigateToFolder(URI.file(droppedPath).toString());
					} else {
						console.log('[SideX] Opening file preview:', droppedPath);
						await invoke('open_file_preview', { path: droppedPath });
					}
				} catch (e) {
					console.error('[SideX] Failed to stat dropped path:', droppedPath, e);
				}
			}).then((unlistenFn) => {
				unlisten = unlistenFn;
				console.log('[SideX] DragDropEvent listener registered');
			}).catch((e) => {
				console.error('[SideX] Failed to register DragDropEvent listener:', e);
			});

			(window as any).__sidex_dragDropUnlisten = () => {
				if (unlisten) {
					unlisten();
					unlisten = null;
					console.log('[SideX] DragDropEvent listener unregistered');
				}
				if (filePreviewUnlisten) {
					filePreviewUnlisten();
					filePreviewUnlisten = null;
				}
			};
		})
		.catch((e) => {
			console.error('[SideX] Failed to initialize folder drop:', e);
		});
}

function setupTauriExternalOpener() {
	if (!(globalThis as any).__TAURI_INTERNALS__) {
		return;
	}
	import('@tauri-apps/plugin-shell')
		.then(shell => {
			(window as any).__sidex_shellOpen = (url: string) => {
				shell.open(url).catch(() => {});
			};
		})
		.catch(() => {});
}

function setupWindowStateSave() {
	import('@tauri-apps/api/core')
		.then(({ invoke }) => {
			let saveTimer: ReturnType<typeof setTimeout> | null = null;
			const debouncedSave = () => {
				if (saveTimer) {
					clearTimeout(saveTimer);
				}
				saveTimer = setTimeout(() => {
					invoke('save_window_state', { label: 'main' }).catch(() => {});
				}, 500);
			};

			window.addEventListener('resize', debouncedSave);
			window.addEventListener('beforeunload', () => {
				invoke('save_window_state', { label: 'main' }).catch(() => {});
			});
		})
		.catch(() => {});
}

const TITLEBAR_NO_DRAG_SELECTOR =
	'a, button, input, select, textarea, [contenteditable="true"], [draggable="true"], ' +
	'.action-item, .command-center, .window-controls-container, .window-icon, ' +
	'.menubar, .monaco-menu, .monaco-action-bar, .window-title, .action-toolbar-container, ' +
	'.center-adjacent-toolbar-container, .tabs-container, .tab, .monaco-list, .pane-header, ' +
	'.composite.title, .split-view-view, .editor-group-container';

function setupNativeWindowDragging() {
	let appWindow: { startDragging(): Promise<void> } | null = null;
	import('@tauri-apps/api/window')
		.then(mod => {
			appWindow = mod.getCurrentWindow();
		})
		.catch(() => {});

	document.addEventListener('mousedown', (e: MouseEvent) => {
		if (e.button !== 0 || e.defaultPrevented || !appWindow) {
			return;
		}
		const target = e.target as HTMLElement | null;
		if (!target?.closest('.part.titlebar')) {
			return;
		}
		if (target.closest(TITLEBAR_NO_DRAG_SELECTOR)) {
			return;
		}
		appWindow.startDragging().catch(() => {});
	});
}

function setupMenuActions(executeCommand: (commandId: string) => Promise<unknown>) {
	const menuToCommand: Record<string, string> = {
		// File
		new_file: 'workbench.action.files.newUntitledFile',
		new_window: 'workbench.action.newWindow',
		open_file: 'workbench.action.files.openFile',
		open_folder: 'workbench.action.files.openFolder',
		save: 'workbench.action.files.save',
		save_as: 'workbench.action.files.saveAs',
		save_all: 'workbench.action.files.saveAll',
		close_editor: 'workbench.action.closeActiveEditor',
		close_window: 'workbench.action.closeWindow',
		// Edit
		find: 'actions.find',
		replace: 'editor.action.startFindReplaceAction',
		find_in_files: 'workbench.action.findInFiles',
		replace_in_files: 'workbench.action.replaceInFiles',
		// Selection
		expand_selection: 'editor.action.smartSelect.expand',
		shrink_selection: 'editor.action.smartSelect.shrink',
		copy_line_up: 'editor.action.copyLinesUpAction',
		copy_line_down: 'editor.action.copyLinesDownAction',
		move_line_up: 'editor.action.moveLinesUpAction',
		move_line_down: 'editor.action.moveLinesDownAction',
		add_cursor_above: 'editor.action.insertCursorAbove',
		add_cursor_below: 'editor.action.insertCursorBelow',
		select_all_occurrences: 'editor.action.selectHighlights',
		// View
		command_palette: 'workbench.action.showCommands',
		explorer: 'workbench.view.explorer',
		search: 'workbench.view.search',
		source_control: 'workbench.view.scm',
		debug: 'workbench.view.debug',
		extensions: 'workbench.view.extensions',
		problems: 'workbench.actions.view.problems',
		output: 'workbench.action.output.toggleOutput',
		terminal: 'workbench.action.terminal.toggleTerminal',
		debug_console: 'workbench.debug.action.toggleRepl',
		toggle_fullscreen: 'workbench.action.toggleFullScreen',
		zoom_in: 'workbench.action.zoomIn',
		zoom_out: 'workbench.action.zoomOut',
		reset_zoom: 'workbench.action.zoomReset',
		// Go
		back: 'workbench.action.navigateBack',
		forward: 'workbench.action.navigateForward',
		go_to_file: 'workbench.action.quickOpen',
		go_to_symbol: 'workbench.action.showAllSymbols',
		go_to_line: 'workbench.action.gotoLine',
		go_to_definition: 'editor.action.revealDefinition',
		go_to_references: 'editor.action.goToReferences',
		// Run
		start_debugging: 'workbench.action.debug.start',
		run_without_debugging: 'workbench.action.debug.run',
		stop_debugging: 'workbench.action.debug.stop',
		restart_debugging: 'workbench.action.debug.restart',
		toggle_breakpoint: 'editor.debug.action.toggleBreakpoint',
		// Terminal
		new_terminal: 'workbench.action.terminal.new',
		split_terminal: 'workbench.action.terminal.split',
		run_task: 'workbench.action.tasks.runTask',
		run_build_task: 'workbench.action.tasks.build',
		// Help
		check_actions_updates: 'sidex.update.checkActions',
		select_update_channel: 'sidex.update.selectChannel',
		keyboard_shortcuts: 'workbench.action.openGlobalKeybindings',
		settings: 'workbench.action.openSettings2',
		keybindings: 'workbench.action.openGlobalKeybindings'
	};

	(window as any).__sidex_menu_action = async (menuId: string) => {
		if (menuId === 'open_folder') {
			sidexOpenFolder();
			return;
		}

		let commandId = menuToCommand[menuId];
		if (menuId === 'find') {
			const editorService = (window as any).__sidex_editorService;
			// macOS can deliver Cmd+F through the native menu instead of a keydown.
			if (document.activeElement?.closest('.terminal-wrapper')) {
				commandId = 'workbench.action.terminal.focusFind';
			} else if (editorService?.activeEditor?.typeId === 'workbench.editors.webviewInput') {
				try {
					await (window as any).__sidex_commandService?.executeCommand('editor.action.webvieweditor.showFind');
				} catch {}
				return;
			}
		}

		if (!commandId) {
			console.warn(`[SideX] Unknown menu action: ${menuId}`);
			return;
		}
		try {
			const event = new CustomEvent('sidex-command', { detail: { commandId } });
			window.dispatchEvent(event);
		} catch (e) {
			runtimeErrors.record('window.command', e);
			console.error(`[SideX] Failed to execute menu command ${commandId}:`, e);
		}
	};

	// Native menu events arrive as CustomEvents from the Rust backend
	window.addEventListener('sidex-native-menu', ((e: CustomEvent) => {
		const menuId = e.detail;
		if (typeof menuId === 'string' && (window as any).__sidex_menu_action) {
			(window as any).__sidex_menu_action(menuId);
		}
	}) as EventListener);

	// Listen for command execution via keyboard shortcuts forwarded from native menu
	window.addEventListener('sidex-command', async (e: any) => {
		const commandId = e.detail?.commandId;
		if (!commandId) {
			return;
		}
		if (
			commandId === 'workbench.action.files.openFolder' ||
			commandId === 'workbench.action.files.openFolderViaWorkspace'
		) {
			sidexOpenFolder();
			return;
		}
		try {
			await executeCommand(commandId);
		} catch (err) {
			runtimeErrors.record('window.command', err);
			console.error(`[SideX] Command ${commandId} failed:`, err);
		}
	});
}

/**
 * After NLS translations are loaded into `_VSCODE_NLS_MESSAGES`, send
 * translated labels to the Rust side so the native macOS menu bar updates.
 */
async function updateNativeMenuLabels(nlsEntries: NlsEntry[]) {
	if (!navigator.userAgent.includes('Mac')) {
		return;
	}

	const nlsMessages: string[] | undefined = (globalThis as any)._VSCODE_NLS_MESSAGES;
	if (!nlsMessages) {
		return;
	}

	// NLS key -> native menu item ID.
	// Submenu headers use the submenu IDs from lib.rs; individual items use
	// the MenuItemBuilder IDs.  Keys come from menubarControl.ts / the
	// various contribution files.
	const nlsKeyToMenuId: Record<string, string> = {
		// Submenu titles
		mFile: 'file_menu',
		mEdit: 'edit_menu',
		mSelection: 'selection_menu',
		mView: 'view_menu',
		mGoto: 'go_menu',
		mRun: 'run_menu',
		mTerminal: 'terminal_menu',
		mHelp: 'help_menu',
		// File menu items
		miNewFile: 'new_file',
		miNewWindow: 'new_window',
		miOpenFile: 'open_file',
		miSave: 'save',
		miSaveAs: 'save_as',
		miCloseEditor: 'close_editor',
		miOpenSettings: 'settings',
		// Edit menu items
		miFind: 'find',
		miReplace: 'replace',
		miFindInFiles: 'find_in_files',
		miReplaceInFiles: 'replace_in_files',
		// View menu items
		miCommandPalette: 'command_palette',
		miToggleFullScreen: 'toggle_fullscreen',
		miZoomIn: 'zoom_in',
		miZoomOut: 'zoom_out',
		miZoomReset: 'reset_zoom',
		// Go menu items
		miBack: 'back',
		miForward: 'forward',
		miGotoFile: 'go_to_file',
		miGotoSymbolInWorkspace: 'go_to_symbol',
		miGotoLine: 'go_to_line',
		miGotoDefinition: 'go_to_definition',
		// Run menu items
		miStartDebugging: 'start_debugging',
		miRunWithoutDebugging: 'run_without_debugging',
		miStopDebugging: 'stop_debugging',
		miRestartDebugging: 'restart_debugging',
		miToggleBreakpoint: 'toggle_breakpoint',
		// Terminal menu items
		miNewTerminal: 'new_terminal',
		miSplitTerminal: 'split_terminal',
		miRunTask: 'run_task',
		miRunBuildTask: 'run_build_task',
		// Help menu items
		miWelcome: 'welcome',
		miDocumentation: 'documentation',
		miReleaseNotes: 'release_notes',
		miKeyboardShortcuts: 'keyboard_shortcuts',
		miReportIssue: 'report_issue'
	};

	try {
		const labels: Record<string, string> = {};

		for (let i = 0; i < nlsEntries.length; i++) {
			const menuId = nlsKeyToMenuId[nlsEntries[i].key];
			if (menuId) {
				const translated = nlsMessages[i];
				if (typeof translated === 'string' && translated !== nlsEntries[i].msg) {
					labels[menuId] = translated.replace(/&&/g, '').replace(/&/g, '');
				}
			}
		}

		if (Object.keys(labels).length === 0) {
			return;
		}

		const { invoke } = await import('@tauri-apps/api/core');
		await invoke('update_menu_labels', { labels });
	} catch (e) {
		console.warn('[SideX] Could not update native menu labels:', e);
	}
}

boot().catch(err => {
	runtimeErrors.record('window.boot', err);
	console.error('[SideX] Fatal:', err);
	const container = document.createElement('div');
	container.style.cssText = 'padding:40px;color:#ccc;font-family:system-ui';
	const h2 = document.createElement('h2');
	h2.textContent = 'SideX failed to start';
	const pre = document.createElement('pre');
	pre.style.cssText = 'color:#f88;white-space:pre-wrap';
	pre.textContent = (err as Error)?.stack || String(err);
	container.append(h2, pre);
	document.body.replaceChildren(container);
});
