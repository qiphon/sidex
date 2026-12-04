import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync('src-tauri/src/commands/extension_wasm.rs', 'utf8');
test('WASM interactive providers use independent stores outside the registry lock', () => {
  assert.match(source, /extensions: HashMap<String, Arc<ProviderSlot>>/);
  for (const name of ['completion', 'hover', 'references', 'document_symbols']) {
    const body = source.slice(source.indexOf(`pub async fn wasm_provide_${name}_all(`)).split('#[tauri::command]')[0];
    assert.match(body, /provider_slots\(Some\(&language_id\)\)/, name);
    assert.match(body, /spawn_blocking/, name);
    assert.doesNotMatch(body, /state\.inner\.lock\(/, name);
  }
});

test('Quick Open uses a shared path cache on a blocking worker, not the UI thread', () => {
  const search = fs.readFileSync('src-tauri/src/commands/search.rs', 'utf8');
  const command = search.slice(search.indexOf('fn search_files('), search.indexOf('pub fn search_text('));
  assert.match(command, /OnceLock<FilePathSearchCache>/);
  assert.match(command, /spawn_blocking/);
});
