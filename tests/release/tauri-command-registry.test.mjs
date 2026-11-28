import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const lib = readFileSync(new URL('../../src-tauri/src/lib.rs', import.meta.url), 'utf8');
const modules = readFileSync(new URL('../../src-tauri/src/commands/mod.rs', import.meta.url), 'utf8');
const handler = lib.match(/tauri::generate_handler!\[([\s\S]*?)\]\)/);
assert.ok(handler, 'Tauri invoke handler missing');

const sources = new Map();
for (const [, module] of modules.matchAll(/^pub mod (\w+);/gm)) {
	const source = readFileSync(new URL(`../../src-tauri/src/commands/${module}.rs`, import.meta.url), 'utf8');
	const commands = new Set([...source.matchAll(/#\[tauri::command(?:\([^\]]*\))?\]\s*(?:#\[[^\]]*\]\s*)*pub\s+(?:async\s+)?fn\s+(\w+)\s*\(/g)].map(match => match[1]));
	sources.set(module, { commands, exported: modules.includes(`pub use ${module}::*;`), source });
}

const registered = [...handler[1].matchAll(/\bcommands::(?:\w+::)*\w+/g)].map(match => match[0]);
test('every command registered in Tauri has an exported #[tauri::command] implementation', () => {
	assert.ok(registered.length > 200, 'command enumeration should cover the full desktop API');
	const missing = [];
	for (const path of registered) {
		const parts = path.split('::').slice(1);
		const command = parts.pop();
		const candidates = parts.length
			? [sources.get(parts[0])]
			: [...sources.values()].filter(module => module.exported);
		if (!candidates.some(module => module?.commands.has(command))) {
			missing.push(path);
		}
	}
	assert.deepEqual(missing, [], 'registered commands must have generated Tauri handlers');
});

test('file preview is dispatched to the existing editor event', () => {
	const window = sources.get('window');
	assert.ok(window.commands.has('open_file_preview'));
	assert.match(window.source, /emit\(\s*"sidex-open-file-preview"\s*,\s*path\s*\)/);
});

test('repository discovery uses the existing Git scanner and validates the path', () => {
	const git = sources.get('git');
	assert.ok(git.commands.has('git_find_repos'));
	const command = git.source.slice(git.source.indexOf('pub async fn git_find_repos'));
	assert.match(command, /validate_path\(&path\)/);
	assert.match(command, /sidex_git::find_git_repos\(/);
});

test('keyboard layout commands call the existing native layout APIs', () => {
	const keymap = sources.get('keymap');
	assert.ok(keymap.commands.has('keymap_get_current_layout'));
	assert.ok(keymap.commands.has('keymap_get_physical_mapping'));
	assert.match(keymap.source, /sidex_keymap::layout::get_keyboard_layout\(/);
	assert.match(keymap.source, /sidex_keymap::layout::get_physical_mapping\(/);
});
