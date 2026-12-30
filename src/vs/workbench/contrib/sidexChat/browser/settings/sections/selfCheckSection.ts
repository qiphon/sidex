import { attachSettingsList } from '../settingsList.js';
import type { SettingsSection } from '../sidexSettingsPanel.js';
import { getSelfCheck } from '../../selfCheckContribution.js';
import { showConfirmDialog } from '../../components/confirmDialog.js';
import { operations, reasons, runtimeErrors } from '../../../../../../../runtime-errors.js';
import { startupSpan } from '../../../../../../../startup-log.js';

type Invoke = ((command: string, args?: Record<string, unknown>) => Promise<unknown>) | null;

function renderRecentErrors(container: HTMLElement): void {
	const details = document.createElement('details');
	details.style.margin = '12px 0';
	const heading = document.createElement('summary');
	heading.textContent = '近期错误日志（当前窗口）';
	heading.style.cursor = 'pointer';
	const help = document.createElement('p');
	help.textContent = '保留最近 100 条，10 秒内同类错误合并计数。仅本地查看，不参与 AI 分析或报告导出。';
	const controls = document.createElement('div');
	controls.style.cssText = 'display:flex;gap:8px';
	const search = document.createElement('input');
	search.type = 'search';
	search.placeholder = '搜索操作或原因，如 保存文件、权限、update.actions';
	search.setAttribute('aria-label', '搜索近期错误日志');
	search.style.cssText = 'flex:1;min-width:0;padding:4px 8px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent)';
	const refresh = document.createElement('button');
	refresh.type = 'button';
	refresh.className = 'monaco-button';
	refresh.style.width = 'auto';
	refresh.textContent = '刷新';
	const output = document.createElement('pre');
	output.className = 'sidex-list-viewport';
	output.style.cssText = 'max-height:280px;overflow:auto;white-space:pre-wrap;user-select:text;font:inherit;line-height:1.6';
	const show = () => {
		const entries = runtimeErrors.search(search.value);
		output.textContent = entries.map(({ time, operation, reason, count }) =>
			`${new Date(time).toLocaleString()}  ${operations[operation]} ×${count}\n${operation} · ${reason}  ${reasons[reason]}`
		).join('\n\n') || (search.value.trim() ? '没有匹配的错误。' : '当前窗口暂无错误记录。');
	};
	refresh.onclick = show;
	search.oninput = show;
	details.ontoggle = () => { if (details.open) { show(); } };
	controls.append(search, refresh);
	details.append(heading, help, controls, output);
	container.appendChild(details);
}

export class SelfCheckSection implements SettingsSection {
	private unsubscribe?: () => void;
	private disposed = false;
	constructor(private readonly invoke: Invoke) {}
	render(container: HTMLElement): void {
		const title = document.createElement('h2');
		title.textContent = 'AI 自检';
		container.appendChild(title);
		const description = document.createElement('p');
		description.textContent = '启动后自动检查本地 AI 服务、扩展服务和编辑器配置。报告不含项目文件、原始日志或凭据。';
		container.appendChild(description);
		renderRecentErrors(container);
		const check = getSelfCheck();
		const invoke = this.invoke;
		if (!check || !invoke) { container.append('自检服务尚未初始化，请稍后重新打开设置。'); return; }
		const status = document.createElement('p');
		status.setAttribute('role', 'status');
		const label = document.createElement('label');
		const opt = document.createElement('input');
		opt.type = 'checkbox';
		opt.disabled = true;
		label.append(opt, ' 启用启动时 OpenAI AI 分析（需要已配置的 OpenAI API 密钥，可能产生费用）');
		container.append(label, status);
		void invoke('self_check_ai_enabled').then(value => { opt.checked = value === true; opt.disabled = false; }, () => { status.textContent = '无法读取 AI 分析设置。'; });
		opt.onchange = async () => {
			const enabled = opt.checked;
			opt.disabled = true;
			try {
				if (enabled && !await showConfirmDialog({ title: '启用 AI 自检分析？', body: ['每次启动时向 OpenAI 发送固定的诊断项目和状态，不发送文件、日志、路径或密钥。', '需要 API 密钥，可能产生 API 费用。'], confirmLabel: '启用' })) { opt.checked = false; return; }
				await invoke('self_check_set_ai_enabled', { enabled });
				status.textContent = enabled ? '已启用，可立即重新检查。' : 'AI 分析已关闭，本地自检仍然可用。';
			} catch { opt.checked = !enabled; status.textContent = '无法保存设置。'; }
			finally { opt.disabled = false; }
		};
		const actions = document.createElement('div');
		actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin:12px 0';
		const button = (parent: HTMLElement, text: string, action: () => void) => {
			const element = document.createElement('button');
			element.type = 'button'; element.className = 'monaco-button'; element.style.width = 'auto';
			element.textContent = text; element.onclick = action; parent.appendChild(element); return element;
		};
		const run = button(actions, '立即检查', () => { void check.run(); });
		const exportReport = button(actions, '导出 JSON 报告', async () => {
			const report = check.report;
			if (!report) { return; }
			const trace = startupSpan('self-check-export');
			exportReport.disabled = true;
			try {
				const { save } = await import('@tauri-apps/plugin-dialog');
				const path = await save({ defaultPath: 'sidex-self-check.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
				if (path) { await invoke('write_file', { path, content: JSON.stringify(report, null, 2) }); status.textContent = '报告已导出。'; }
				trace.ready();
			} catch (error) {
				runtimeErrors.record('self-check.export', error);
				trace.failed();
				status.textContent = '报告导出失败。';
			}
			finally { exportReport.disabled = !check.report; }
		});
		container.appendChild(actions);
		const result = document.createElement('div');
		container.appendChild(result);
		const checksState = {};
		const refresh = () => {
			if (this.disposed) { return; }
			run.disabled = check.running;
			exportReport.disabled = !check.report || check.running;
			result.replaceChildren();
			if (check.running) { result.append('正在自检，请稍候…'); return; }
			const report = check.report;
			if (!report) { result.append('等待启动自检，或点击立即检查。'); return; }
			const time = document.createElement('p'); time.textContent = `检查时间：${new Date(report.checkedAt).toLocaleString()}`; result.append(time);
			const list = document.createElement('ul');
			const names = { ok: '通过', warning: '警告', error: '失败', unknown: '未知' };
			for (const item of report.checks) { const li = document.createElement('li'); li.textContent = `${names[item.status]}：${item.message}`; list.appendChild(li); }
			const checksTitle = document.createElement('strong');
			checksTitle.textContent = '检查结果';
			result.append(checksTitle, list);
			attachSettingsList(checksTitle, list, '搜索检查结果', { state: checksState });
			const summary = document.createElement('p'); summary.style.whiteSpace = 'pre-wrap';
			summary.textContent = report.ai.state === 'ready' ? `AI 建议：${report.ai.summary}` : report.ai.state === 'disabled' ? 'AI 分析未运行。' : report.ai.state === 'stale' ? '配置已调整，重新检查可生成最新 AI 建议。' : 'AI 分析不可用，请检查 OpenAI API 配置或网络。';
			result.append(summary);
			if (report.fix) {
				const fix = report.fix;
				const preview = document.createElement('p'); preview.textContent = `配置修复预览（仅用户设置）：${fix.key} → ${fix.value}`; result.append(preview);
				const apply = button(result, '确认修复', async () => {
					apply.disabled = true;
					const confirmed = await showConfirmDialog({ title: '修复内置配置？', body: [`将用户设置 ${fix.key} 恢复为 ${fix.value}。`, '不会修改项目文件或工作区设置。'], confirmLabel: '应用修复' });
					if (confirmed) { status.textContent = await check.applyFix(true) ? '已修复配置。' : '配置已变化或写入失败，请重新检查。'; }
					apply.disabled = false;
				});
			}
		};
		this.unsubscribe = check.listen(refresh);
		refresh();
	}
	dispose(): void { this.disposed = true; this.unsubscribe?.(); }
}
