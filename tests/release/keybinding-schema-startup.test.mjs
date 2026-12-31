import { test, expect } from 'bun:test';
import { transform } from 'esbuild';
import { readFileSync } from 'node:fs';

test('extension registration publishes the latest shortcut schema without scanning commands before the first read', async () => {
  const source = readFileSync('src/vs/workbench/services/keybinding/browser/keybindingService.ts', 'utf8');
  const { code } = await transform(source.slice(source.indexOf('class KeybindingsJsonSchema {'), source.indexOf('registerSingleton(IKeybindingService,')), { loader: 'ts' });
  let schema, notifications = 0, scans = 0;
  const registry = {
    registerSchema(id, value) { expect(id).toBe('vscode://schemas/keybindings'); schema = value; },
    notifySchemaChanged() { notifications++; }
  };
  const commands = new Map([['privateCommand', {}], ['_internal', {}]]);
  const Schema = new Function('Registry', 'Extensions', 'CommandsRegistry', 'MenuRegistry', 'nls', 'isLocalizedString',
    code + '; return KeybindingsJsonSchema;')(
    { as: () => registry }, {}, { getCommands() { scans++; return commands; } },
    { getCommand() {}, getCommands: () => new Map([['menu.action', {}]]) }, { localize: (_, msg) => msg }, () => false);
  const service = new Schema();
  service.updateSchema([{ title: 'old' }]);
  commands.set('ext.build', { metadata: { description: 'Build', args: [{ schema: { type: 'string' } }] } });
  service.updateSchema([{ title: 'latest' }]);
  expect(notifications).toBe(2);
  expect(scans).toBe(0);
  const { commandNames, commandType, commandsSchemas } = JSON.parse(JSON.stringify(schema)).definitions;
  expect(commandNames.enum).toEqual(['privateCommand', 'ext.build', 'menu.action']);
  expect(commandNames.enumDescriptions).toEqual(['', 'Build', '']);
  expect(commandType.anyOf[1].enum).toContain('-ext.build');
  expect(commandsSchemas.allOf).toHaveLength(2);
  expect(commandsSchemas.allOf[0].then.properties.args).toEqual({ type: 'string' });
  expect(commandsSchemas.allOf[1].title).toBe('latest');
  const held = schema.definitions.commandNames.enum;
  expect(scans).toBe(1);
  commands.delete('ext.build');
  service.updateSchema([]);
  expect(held).not.toContain('ext.build');
  expect(schema.definitions.commandsSchemas.allOf).toEqual([]);
  expect(scans).toBe(2);
  expect(notifications).toBe(3);
});
