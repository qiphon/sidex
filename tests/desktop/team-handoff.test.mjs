// Use independent pages for both editors and the background host. Only native
// routing, persistence, and the upstream model are replaced at the IPC boundary.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';
import { existsSync } from 'node:fs';

test('a second editor takes control and can approve after the first editor closes', () => handoff(false), 90000);
test('closing the last workbench before opening a new one keeps pending tasks available', () => handoff(true), 90000);

test(
	'a new process restores a pending approval without rerunning the planner or the completed worker',
	() => handoff(true, true),
	90000
);

async function handoff(closeFirst, restart = false) {
	expect(existsSync('dist/team-host.html')).toBe(true);
	const launch = () =>
		chromium.launch({
			executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined,
		});
	let browser = await launch();
	let disk,
		interrupted = false;
	const origin = 'https://tauri.localhost/';
	const errors = [],
		stored = [],
		dirty = [];
	try {
		async function surface(label) {
			const page = await browser.newPage({ viewport: { width: 1380, height: 960 } });
			page.on('pageerror', err => errors.push(err.message));
			page.setDefaultTimeout(15000);
			await page.route('**/*', r => {
				const u = new URL(r.request().url());
				return u.href.startsWith(origin)
					? r.fulfill({ path: 'dist' + (u.pathname === '/' ? '/index.html' : u.pathname) }).catch(() => r.abort())
					: r.abort();
			});
			const folder = '/project-' + label,
				file = folder + '/main.ts';
			await page.addInitScript(installDesktop, {
				folder,
				files: [file],
				launches: [
					{ path: folder, isDirectory: true },
					{ path: file, isDirectory: false },
				],
			});
			await page.addInitScript(label => {
				const bridge = window.__TAURI_INTERNALS__,
					invoke = bridge.invoke;
				bridge.metadata.currentWindow.label = bridge.metadata.currentWebview.label =
					label === 'host' ? 'sidex-team-host' : 'main';
				window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
				window.callbacks = new Map();
				window.responses = {};
				window.calls = [];
				window.writes = [];
				window.prompts = 0;
				bridge.transformCallback = fn => {
					const id = window.callbacks.size + 1;
					window.callbacks.set(id, fn);
					return id;
				};
				bridge.invoke = async (cmd, args = {}, ...rest) => {
					if (cmd === 'team_host_dirty') {
						window.protectedBeforeEditing ??= !window.__sidex_editorService?.activeTextEditorControl?.getModel();
					}
					if (cmd === 'plugin:event|listen' && args.event === 'sidex-team-request') {
						window.handle = window.callbacks.get(args.handler);
						return 10;
					}
					if (cmd === 'plugin:event|listen' && args.event === 'tauri://close-requested') {
						window.closing = window.callbacks.get(args.handler);
						return 11;
					}
					if (cmd === 'plugin:dialog|message') {
						window.prompts++;
						return args.buttons.OkCancelCustom[0];
					}
					if (cmd === 'plugin:window|close') {
						window.confirmed = true;
						return;
					}
					if (cmd === 'team_host_reply') {
						window.responses[args.id](args.result);
						delete window.responses[args.id];
						return;
					}
					if (cmd === 'team_host_ready') {
						window.ready = true;
						return;
					}
					if (cmd === 'team_host_claim') return true;
					if (cmd === 'team_host_busy') {
						window.busy = args.busy;
						return;
					}
					if (cmd === 'team_host_list') return { local: label, hosts: ['A'], editors: ['A', 'B'] };
					if (
						cmd.startsWith('team_checkpoint_') ||
						cmd === 'team_host_call' ||
						cmd === 'team_host_dirty' ||
						cmd === 'session_save_message' ||
						cmd === 'session_load'
					)
						return window.native(cmd, args);
					if (cmd === 'server_endpoint')
						return { running: true, port: 7433, wsUrl: 'ws://127.0.0.1:7433', httpUrl: 'http://127.0.0.1:7433' };
					if (cmd === 'agent_team_tool') {
						window.writes.push(args.request);
						return { output: 'ok', version: '1', before: '' };
					}
					return invoke(cmd, args, ...rest);
				};
				const base = window.fetch;
				window.fetch = (url, ...args) =>
					String(url).endsWith('/v1/models')
						? Promise.resolve(Response.json([{ id: 'test/main', provider: 'test', name: 'Main' }]))
						: base(url, ...args);
				window.WebSocket = class extends EventTarget {
					static OPEN = 1;
					readyState = 1;
					constructor(url) {
						super();
						if (url.includes('/v1/stream')) setTimeout(() => this.onopen?.(), 1);
					}
					close() {
						this.readyState = 3;
					}
					emit(chunk) {
						this.onmessage?.({ data: JSON.stringify(chunk) });
					}
					finish(content) {
						this.emit({ type: 'text', content });
						this.emit({ type: 'done' });
					}
					send(data) {
						const msg = JSON.parse(data);
						if (msg.type === 'tool_response') {
							this.finish('saved');
							return;
						}
						if (!msg.message) return;
						const role = msg.sidex_team_role;
						window.calls.push(role);
						if (role === 'planner')
							this.finish(
								JSON.stringify({
									tasks: [
										{ id: 'a', title: 'Implementation', goal: 'add', paths: ['new.ts'] },
										{ id: 'b', title: 'Investigation', goal: 'inspect', paths: [] },
									],
								})
							);
						if (role === 'worker' && !window.writer) {
							window.writer = this;
							this.emit({
								type: 'tool_request',
								tool_call_id: 'write',
								name: 'write_file',
								arguments: JSON.stringify({ content: 'ok', path: 'new.ts' }),
							});
						} else if (role === 'worker') window.reader = this;
						if (role === 'reviewer') this.finish('{"passed":true,"summary":"checks passed"}');
						if (role === 'summary') this.finish('Final report from original host');
					}
				};
			}, label);
			await page.exposeFunction('native', async (cmd, args) => {
				if (cmd === 'team_host_dirty') {
					dirty.push([label, args.paths]);
					return;
				}
				if (cmd === 'team_checkpoint_save') {
					disk = JSON.stringify(args.checkpoint);
					return;
				}
				if (cmd === 'team_checkpoint_list') return interrupted && disk ? [JSON.parse(disk).info] : [];
				if (cmd === 'team_checkpoint_claim') {
					expect(args.ticket).toBe(JSON.parse(disk).info.ticket);
					interrupted = false;
					return JSON.parse(disk);
				}
				if (cmd === 'session_load')
					return stored.filter(m => m.sessionId === args.sessionId).map(m => ({ ...m, created_at: m.createdAt }));
				if (cmd === 'session_save_message') {
					if (args.teamTurn) disk = undefined;
					stored.push({ ...args, writer: label });
					return;
				}
				expect(args.host).toBe('A');
				return host.evaluate(
					({ client, request }) =>
						new Promise(resolve => {
							const id = crypto.randomUUID();
							window.responses[id] = resolve;
							window.handle({ payload: { id, client, request } });
						}),
					{ client: label, request: args.request }
				);
			});
			await page.goto(origin + (label === 'host' ? 'team-host.html' : ''), { waitUntil: 'domcontentloaded' });
			return page;
		}
		let host = await surface('host');
		await host.waitForFunction(() => window.ready);
		expect(
			await host.evaluate(() => performance.getEntriesByType('resource').some(r => r.name.includes('workbench.')))
		).toBe(false);
		const a = await surface('A');
		await a.click('.sidex-chat-bubble');
		await a.waitForFunction(() => document.querySelector('.sc-model-btn')?.textContent.includes('Main'));
		await a.selectOption('.sc-team-mode', 'team');
		await a.fill('.sc-textarea', 'Build a helper');
		await a.press('.sc-textarea', 'Enter');
		await a.waitForSelector('.sc-team-approval');
		async function closeEditor() {
			await a.evaluate(() => window.closing({ event: 'tauri://close-requested', payload: null, id: 11 }));
			expect(await a.evaluate(() => [window.prompts, window.confirmed])).toEqual([0, true]);
			await a.close();
			expect(await host.evaluate(() => window.busy)).toBe(true);
		}
		if (restart) {
			await host.evaluate(() => window.reader.finish('verified before shutdown'));
			await a.waitForFunction(() => document.querySelector('.sc-team-running-progress')?.textContent === '2/5');
			await browser.close();
			expect(JSON.parse(disk).info.done).toBe(2);
			interrupted = true;
			browser = await launch();
			host = await surface('host');
			await host.waitForFunction(() => window.ready);
			const reopened = await surface('A');
			await reopened.click('.sidex-chat-bubble');
			await reopened.waitForFunction(() => document.querySelector('.sc-model-btn')?.textContent.includes('Main'));
			await reopened.waitForSelector('.sc-team-recovery-row');
			expect(await reopened.locator('.sc-team-recovery-row').innerText()).toContain('Build a helper');
			expect(await host.evaluate(() => window.calls)).toEqual([]);
			await reopened.click('.sc-team-resume');
			await reopened.waitForSelector('.sc-team-approve');
			expect(await host.evaluate(() => window.writes)).toEqual([]);
			await reopened.click('.sc-team-approve');
			await reopened.getByText('Final report from original host', { exact: false }).first().waitFor();
			expect(await host.evaluate(() => window.calls)).toEqual(['worker', 'reviewer', 'summary']);
			expect(await host.evaluate(() => window.writes.length)).toBe(1);
			expect(stored.map(m => m.role)).toEqual(['user', 'assistant']);
			expect(disk).toBeUndefined();
			await reopened.waitForSelector('.sc-team-recovery-row', { state: 'hidden' });
			expect(errors).toEqual([]);
			return;
		}
		if (closeFirst) await closeEditor();
		const b = await surface('B');
		await b.waitForFunction(
			() => window.__sidex_editorService?.activeTextEditorControl?.getModel()?.uri.path === '/project-B/main.ts'
		);
		expect(await b.evaluate(() => window.protectedBeforeEditing)).toBe(true);
		await b.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel().setValue('unsaved'));
		await b.click('.sidex-chat-bubble');
		await b.waitForSelector('.sc-team-running-row');
		expect(await b.locator('.sc-team-running').innerText()).toContain('Build a helper');
		expect(await b.locator('.sc-team-approve:visible').count()).toBe(0);
		await b.click('.sc-team-takeover');
		await b.waitForSelector('.sc-team-approve');
		if (!closeFirst) await a.waitForSelector('.sc-team-approve', { state: 'hidden' });
		expect(dirty.some(([label, paths]) => label === 'B' && paths.includes('/project-B/main.ts'))).toBe(true);
		expect(await b.locator('.sc-team-running').evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
		if (!closeFirst) {
			await a.waitForFunction(
				() => document.querySelector('.sc-stop-btn')?.disabled || !document.querySelector('.sc-stop-btn')?.offsetWidth
			);
			await closeEditor();
		}
		await host.evaluate(() => window.reader.finish('done'));
		await b.click('.sc-team-approve');
		await b.getByText('Final report from original host', { exact: false }).first().waitFor();
		expect(await host.evaluate(() => window.calls)).toEqual(['planner', 'worker', 'worker', 'reviewer', 'summary']);
		expect(await b.evaluate(() => window.calls)).toEqual([]);
		expect(await host.evaluate(() => window.writes.map(x => x.cwd))).toEqual(['/project-A']);
		expect(stored.map(m => [m.writer, m.role])).toEqual([
			['A', 'user'],
			['host', 'assistant'],
		]);
		expect(dirty.some(([label]) => label === 'A')).toBe(true);
		expect(dirty.some(([label]) => label === 'B')).toBe(true);
		await b.waitForSelector('.sc-team-running-row', { state: 'hidden' });
		expect(errors).toEqual([]);
	} finally {
		await browser.close();
	}
}
