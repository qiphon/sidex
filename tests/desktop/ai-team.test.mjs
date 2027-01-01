// Production workbench with the native IPC and provider boundaries replaced.
import { test, expect } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

test('team rounds use distinct sessions, hold writes for approval, survive collapse, and join before review', async () => {
	const browser = await chromium.launch({
		executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined,
	});
	try {
		const page = await browser.newPage({ viewport: { width: 1350, height: 960 } });
		page.setDefaultTimeout(20000);
		const origin = 'https://tauri.localhost/';
		await page.route('**/*', r => {
			const url = new URL(r.request().url());
			return url.href.startsWith(origin)
				? r.fulfill({ path: 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname) }).catch(() => r.abort())
				: r.abort();
		});
		const folder = '/project',
			file = folder + '/one.ts';
		await page.addInitScript(installDesktop, {
			folder,
			files: [file, folder + '/helper.ts'],
			launches: [
				{ path: folder, isDirectory: true },
				{ path: file, isDirectory: false },
			],
		});
		await page.addInitScript(() => {
			const invoke = window.__TAURI_INTERNALS__.invoke;
			window.writes = [];
			window.calls = [];
			window.waiting = [];
			window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
				if (cmd === 'server_endpoint')
					return { running: true, port: 7433, wsUrl: 'ws://127.0.0.1:7433', httpUrl: 'http://127.0.0.1:7433' };
				if (cmd === 'agent_team_tool') {
					window.writes.push(args.request);
					return { output: 'written', version: 'a1', before: 'previousText' };
				}
				return invoke(cmd, args);
			};
			const fetch0 = window.fetch;
			window.fetch = async (input, ...args) =>
				String(input).endsWith('/v1/models')
					? Response.json([
							{ id: 'test/main', name: 'Main', provider: 'test' },
							{ id: 'test/aux', name: 'Aux', provider: 'test' },
						])
					: fetch0(input, ...args);
			window.WebSocket = class extends EventTarget {
				static OPEN = 1;
				readyState = 1;
				constructor(url) {
					super();
					if (url.includes('/v1/stream')) setTimeout(() => this.onopen?.(), 10);
				}
				close() {
					this.readyState = 3;
				}
				emit(data) {
					this.onmessage?.({ data: JSON.stringify(data) });
				}
				finish(content) {
					this.emit({ type: 'text', content });
					this.emit({ type: 'done' });
				}
				send(raw) {
					const msg = JSON.parse(raw);
					if (msg.type === 'tool_response') {
						this.finish(msg.error ? 'denied' : 'worker changed file');
						return;
					}
					if (!msg.message) return;
					window.calls.push(msg);
					const role = msg.sidex_team_role;
					if (role === 'planner')
						this.finish(
							JSON.stringify({
								tasks: [
									{ id: 'a', title: 'Alpha', goal: 'add helper', paths: ['helper.ts'], dependsOn: [] },
									{ id: 'b', title: 'Beta', goal: 'investigate', paths: [], dependsOn: [] },
								],
							})
						);
					if (role === 'worker') window.waiting.push(this);
					if (role === 'reviewer') this.finish(JSON.stringify({ passed: true, summary: 'verified changes' }));
					if (role === 'summary') this.finish('Final team report');
					if (role === 'solo') this.finish('Solo reply');
				}
			};
		});
		await page.goto(origin, { waitUntil: 'domcontentloaded' });
		await page.click('.sidex-chat-bubble');
		await page.waitForSelector('.sc-team-mode');
		await page.selectOption('.sc-team-mode', 'team');
		await page.click('.sc-team-configure');
		await page.waitForSelector('.sc-team-worker-model option[value="test/aux"]', { state: 'attached' });
		await page.selectOption('.sc-team-worker-model', 'test/aux');
		await page.click('.sc-team-configure');
		await page.fill('.sc-textarea', 'Implement helper with tests');
		await page.press('.sc-textarea', 'Enter');
		await page.waitForFunction(() => window.waiting.length === 2);
		const calls = await page.evaluate(() => window.calls);
		expect(new Set(calls.map(x => x.session_id)).size).toBe(3);
		expect(calls.map(c => c.cwd)).toEqual([folder, folder, folder]);
		expect(calls.slice(1).map(c => c.model)).toEqual(['test/aux', 'test/aux']);
		await page.click('.sidex-chat-minimize');
		await page.evaluate(() => {
			const worker = window.waiting[0];
			worker.emit({
				type: 'tool_request',
				name: 'write_file',
				tool_call_id: 'one',
				arguments: JSON.stringify({ path: 'helper.ts', content: '// ok' }),
			});
			window.waiting[1].finish('investigation done');
		});
		await page.click('.sidex-chat-bubble');
		await page.waitForSelector('.sc-team-approval');
		expect(await page.evaluate(() => [window.writes.length, window.calls.length])).toEqual([0, 3]);
		await page.click('.sc-team-approve');
		await page.getByText('Final team report', { exact: false }).first().waitFor();
		expect(await page.evaluate(() => window.writes.length)).toBe(1);
		expect(await page.evaluate(() => window.calls.map(c => c.sidex_team_role))).toEqual([
			'planner',
			'worker',
			'worker',
			'reviewer',
			'summary',
		]);
		await page.click('.sc-team-file');
		await page.waitForSelector('.monaco-diff-editor .original .view-lines');
		expect(await page.locator('.monaco-diff-editor .original .view-lines').first().innerText()).toContain(
			'previousText'
		);
		await page.selectOption('.sc-team-mode', 'single');
		await page.fill('.sc-textarea', 'Anything else?');
		await page.press('.sc-textarea', 'Enter');
		await page.waitForFunction(() => window.calls.at(-1)?.sidex_team_role === 'solo');
	} finally {
		await browser.close();
	}
}, 75000);
