import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const base = 'src/vs/workbench/contrib/sidexChat/browser/';
async function recoveryPage(check) {
	const bundle = await build({
		entryPoints: [base + 'runningTeams.ts'],
		bundle: true,
		format: 'iife',
		globalName: 'ui',
		write: false
	});
	const browser = await chromium.launch({
		executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined
	});
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(2500);
		const errors = [];
		page.on('pageerror', error => errors.push(error.message));
		await page.setContent(
			'<main class="sidex-chat-view" style="width:305px;height:540px;display:flex;flex-direction:column"><div class="sc-messages" style="flex:1"></div></main><input id="editor">'
		);
		await page.addStyleTag({ content: readFileSync(base + 'media/teamControls.css', 'utf8') });
		await page.addScriptTag({ content: bundle.outputFiles[0].text });
		await page.evaluate(() => {
			window.calls = [];
			window.item = {
				session: 's1',
				turn: 't1',
				ticket: 'v1',
				title: '<b>权限校验</b>',
				done: 2,
				total: 5,
				root: '/src/客户端',
				cwd: '/src/客户端',
				updatedAt: Date.now(),
				models: ['test/code'],
				uncertain: true,
				finalizing: false
			};
			window.teams = {
				running: [],
				recoverable: [item],
				discard: info => {
					calls.push(['discard', info.ticket]);
					return true;
				}
			};
			window.service = {
				teams,
				workspacePath: item.root,
				resumeTeam: info =>
					new Promise(resolve => {
						calls.push(['resume', info.ticket]);
						window.resolveResume = resolve;
					})
			};
			document.querySelector('#editor').focus();
			window.directory = new ui.RunningTeams(document.querySelector('main'), service);
			directory.update();
		});
		await check(page);
		await page.evaluate(() => directory.dispose());
		expect(await page.locator('.sc-team-running').count()).toBe(0);
		expect(errors).toEqual([]);
	} finally {
		await browser.close();
	}
}

test(
	'interrupted tasks show progress immediately, with no execution or automatic focus change',
	() =>
		recoveryPage(async page => {
			const row = page.locator('.sc-team-recovery-row');
			expect(await row.count()).toBe(1);
			expect(await page.locator('.sc-team-running-toggle').innerText()).toContain('待恢复 1');
			expect(await page.locator('.sc-team-running-row').count()).toBe(0);
			const content = await row.innerText();
			for (const text of ['客户端', '<b>权限校验</b>', '2/5', '核对', '恢复', '放弃']) expect(content).toContain(text);
			expect(await row.locator('b').count()).toBe(0);
			expect(await row.evaluate(el => el.clientWidth >= el.scrollWidth)).toBe(true);
			expect(await page.evaluate(() => document.activeElement.id)).toBe('editor');
			expect(await page.evaluate(() => calls)).toEqual([]);
			await page.locator('.sc-team-running-toggle').click();
			expect(await row.isVisible()).toBe(false);
			await page.locator('.sc-team-running-toggle').click();
			await page.locator('.sc-team-running-search').fill('校验');
			expect(await row.isVisible()).toBe(true);
			await page.locator('.sc-team-running-search').fill('其他');
			expect(await row.isVisible()).toBe(false);
			await page.evaluate(() => {
				teams.recoverable = [];
				directory.update();
			});
			expect(await page.locator('.sc-team-running').isVisible()).toBe(false);
		}),
	30000
);

test(
	'a second click never submits twice, and a rejected resume stays retryable',
	() =>
		recoveryPage(async page => {
			const resume = page.locator('.sc-team-resume');
			expect(await resume.count()).toBe(1);
			await resume.evaluate(el => {
				el.click();
				el.click();
			});
			await page.evaluate(() => directory.update());
			expect(await resume.isDisabled()).toBe(true);
			expect(await page.locator('.sc-team-discard').isDisabled()).toBe(true);
			expect(await page.evaluate(() => calls)).toEqual([['resume', 'v1']]);
			await page.evaluate(() => resolveResume(false));
			expect(await resume.isEnabled()).toBe(true);
			expect(await page.locator('.sc-team-running-error').isVisible()).toBe(true);
			await resume.click();
			await page.evaluate(() => {
				teams.recoverable = [];
				teams.running = [
					{ ...item, pending: 0, active: true, isOwner: true, running: ['实现校验逻辑'], status: 'running' }
				];
				directory.update();
				resolveResume(true);
			});
			expect(await page.locator('.sc-team-recovery-row').count()).toBe(0);
			expect(await page.locator('.sc-team-running-row').innerText()).toContain('实现校验逻辑');
			expect(await page.locator('.sc-team-running-error').isVisible()).toBe(false);
		}),
	30000
);

test(
	'old confirmations cannot discard a newer interrupted round or bypass explicit cancellation',
	() =>
		recoveryPage(async page => {
			const discard = page.locator('.sc-team-discard');
			const confirm = page.locator('.sc-team-discard-confirm');
			expect(await discard.count()).toBe(1);
			await discard.click();
			expect(await confirm.isVisible()).toBe(true);
			expect(await page.evaluate(() => calls)).toEqual([]);
			await page.locator('.sc-team-discard-cancel').click();
			expect(await confirm.isVisible()).toBe(false);
			await discard.click();
			const stale = await confirm.elementHandle();
			await page.evaluate(() => {
				teams.recoverable = [{ ...item, ticket: 'v2' }];
				directory.update();
			});
			expect(await confirm.isVisible()).toBe(false);
			await stale.evaluate(el => el.click());
			expect(await page.evaluate(() => calls)).toEqual([]);
			await discard.click();
			await confirm.click();
			expect(await page.evaluate(() => calls)).toEqual([['discard', 'v2']]);
		}),
	30000
);

test(
	'mixed directory gives project guidance, identifies pending result saves and preserves the height cap',
	() =>
		recoveryPage(async page => {
			await page.evaluate(() => {
				teams.running = [
					{ ...item, turn: 'live', session: 'active', pending: 1, running: ['编辑'], status: 'running' }
				];
				teams.recoverable = Array.from({ length: 12 }, (_, i) => ({
					...item,
					turn: 'r' + i,
					session: 's' + i,
					ticket: 'ticket' + i,
					root: i ? item.root : '/src/另一项目',
					uncertain: false,
					finalizing: i === 1
				}));
				directory.update();
			});
			const list = page.locator('.sc-team-running');
			expect(await list.locator('.sc-team-recovery-row').count()).toBe(12);
			const header = await list.locator('.sc-team-running-toggle').innerText();
			for (const text of ['运行中 1', '待恢复 12', '1 待审批']) expect(header).toContain(text);
			expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
			expect((await list.boundingBox()).height).toBeLessThanOrEqual(165);
			expect(await list.locator('.sc-team-running-list').evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
			const remote = list.locator('[data-turn="r0"]');
			expect(await remote.innerText()).toContain('原项目');
			expect(await remote.locator('.sc-team-resume').isDisabled()).toBe(true);
			expect(await list.locator('[data-turn="r1"] .sc-team-resume').innerText()).toContain('保存');
			expect(await page.evaluate(() => calls)).toEqual([]);
		}),
	30000
);
