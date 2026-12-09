import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { terminalShellArgs } from '../../src/terminal-shell-args.ts';

test('macOS zsh profiles start a login shell when arguments are missing or empty', () => {
	for (const args of [undefined, []]) {
		expect(terminalShellArgs('/bin/zsh', args, true)).toEqual(['-l']);
	}
	expect(terminalShellArgs('/bin/zsh', ['-f'], true)).toEqual(['-f']);
	expect(terminalShellArgs('/bin/bash', [], true)).toEqual([]);
	expect(terminalShellArgs('/bin/zsh', [], false)).toEqual([]);
});
test.skipIf(!Bun.which('zsh'))('zsh reads PATH from the login profile', () => {
	const dir = mkdtempSync(join(tmpdir(), 'sidex-zsh-'));
	try {
		writeFileSync(join(dir, '.zprofile'), 'export PATH="/sidex-profile-bin:$PATH"\n');
		const result = spawnSync('zsh', [...terminalShellArgs('/bin/zsh', [], true), '-c', 'print -r -- "$PATH"'], { env: { ...process.env, ZDOTDIR: dir }, encoding: 'utf8' });
		expect(result.status).toBe(0);
		expect(result.stdout.trim().split(':')[0]).toBe('/sidex-profile-bin');
	} finally { rmSync(dir, {recursive: true, force: true}); }
});
