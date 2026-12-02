import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('production builds retain only dedicated native navigation diagnostics in a local file', () => {
  const source = readFileSync('src-tauri/src/lib.rs', 'utf8');
  assert.match(source, /else\s*\{\s*app\.handle\(\)\.plugin\(\s*tauri_plugin_log::Builder::default\(\)[\s\S]*?\.filter\(\|metadata\| metadata\.target\(\) == "sidex_navigation"\)[\s\S]*?TargetKind::LogDir/);
  const navigation = readFileSync('src-tauri/src/commands/extension_wasm.rs', 'utf8');
  assert.match(navigation, /log::info!\(target: "sidex_navigation", "\[SideX-TS\] definition finished/);
});
