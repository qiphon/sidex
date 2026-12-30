/**
 * @Description SideX 桌面工作台缩放命令，由原生菜单和工作台快捷键共用。
 * @FilePath src/vs/workbench/browser/actions/tauriZoom.contribution.ts
 */

import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getZoomLevel, setZoomFactor, setZoomLevel } from '../../../base/browser/browser.js';
import { mainWindow } from '../../../base/browser/window.js';
import { Queue } from '../../../base/common/async.js';
import { KeyCode, KeyMod } from '../../../base/common/keyCodes.js';
import { clamp } from '../../../base/common/numbers.js';
import { localize2 } from '../../../nls.js';
import { Action2, registerAction2 } from '../../../platform/actions/common/actions.js';
import { Categories } from '../../../platform/action/common/actionCommonCategories.js';
import { KeybindingWeight } from '../../../platform/keybinding/common/keybindingsRegistry.js';
import { zoomLevelToZoomFactor } from '../../../platform/window/common/window.js';

const MIN_ZOOM_LEVEL = -5;
const MAX_ZOOM_LEVEL = 5;
const isDesktop = (globalThis as typeof globalThis & { __SIDEX_TAURI__?: boolean }).__SIDEX_TAURI__ === true;

const zoomKey = 'sidex.windowZoomLevel';
const zoomQueue = new Queue<void>();

async function applyZoom(level: number): Promise<void> {
	const factor = zoomLevelToZoomFactor(level);
	await getCurrentWebview().setZoom(factor);
	setZoomFactor(factor, mainWindow);
	setZoomLevel(level, mainWindow);
}

// All desktop windows start at the last successfully selected level. Restoring
// never writes it back, so opening a window cannot overwrite a newer choice.
export async function restoreWindowZoom(): Promise<void> {
	if (!isDesktop || !('__TAURI_INTERNALS__' in mainWindow)) {
		return;
	}
	await zoomQueue.queue(async () => {
		try {
			const saved = await invoke<string | null>('storage_get', { key: zoomKey });
			if (!saved?.trim()) {
				return;
			}
			const level = Number(saved);
			if (Number.isInteger(level) && level >= MIN_ZOOM_LEVEL && level <= MAX_ZOOM_LEVEL) {
				await applyZoom(level);
			}
		} catch (error) {
			console.warn('[SideX] Could not restore window zoom', error);
		}
	});
}

if (isDesktop) {
	const actions = [
		{
			id: 'workbench.action.zoomIn',
			title: localize2('zoomIn', 'Zoom In'),
			step: 1,
			key: KeyCode.Equal,
			secondary: [KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Equal, KeyMod.CtrlCmd | KeyCode.NumpadAdd]
		},
		{
			id: 'workbench.action.zoomOut',
			title: localize2('zoomOut', 'Zoom Out'),
			step: -1,
			key: KeyCode.Minus,
			secondary: [KeyMod.CtrlCmd | KeyCode.NumpadSubtract]
		},
		{
			id: 'workbench.action.zoomReset',
			title: localize2('zoomReset', 'Reset Zoom'),
			step: 0,
			key: KeyCode.Digit0,
			secondary: [KeyMod.CtrlCmd | KeyCode.Numpad0]
		}
	];
	for (const { id, title, step, key, secondary } of actions) {
		registerAction2(class extends Action2 {
			constructor() {
				super({
					id,
					title,
					category: Categories.View,
					f1: true,
					keybinding: { weight: KeybindingWeight.WorkbenchContrib, primary: KeyMod.CtrlCmd | key, secondary }
				});
			}

			run(): Promise<void> {
				return zoomQueue.queue(async () => {
					const level = step === 0 ? 0 : clamp(getZoomLevel(mainWindow) + step, MIN_ZOOM_LEVEL, MAX_ZOOM_LEVEL);
					await applyZoom(level);
					try {
						await invoke('storage_set', { key: zoomKey, value: String(level) });
					} catch (error) {
						console.warn('[SideX] Could not save window zoom', error);
					}
				});
			}
		});
	}
}
