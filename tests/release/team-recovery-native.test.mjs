import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = path => readFileSync('src-tauri/src/' + path, 'utf8');

test('the native bridge separates recovery metadata from the private host snapshot', () => {
	const lib = source('lib.rs');
	const host = source('commands/team_host.rs');
	for (const command of ['list', 'discard', 'claim', 'save']) {
		expect(lib).toContain('commands::team_host::team_checkpoint_' + command);
		const handler = host.split('fn team_checkpoint_' + command + '(')[1]?.split('\n}')[0];
		expect(handler).toContain('require(&window, ' + (['list', 'discard'].includes(command) ? 'MAIN' : 'LABEL') + ')');
	}
	expect(host).toContain('"resume"');
	expect(source('commands/chat_sessions.rs')).toContain('team_turn: Option<String>');
	expect(lib).toContain('Database::open_private(&sidex_db_path)');
	expect(lib).not.toContain('remove_file(&sidex_db_path)');
});
