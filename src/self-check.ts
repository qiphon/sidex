import { runtimeErrors } from './runtime-errors.js';
import { startupSpan } from './startup-log.js';

export const TOKENIZATION_KEY = 'editor.maxTokenizationLineLength';
const TOKENIZATION_DEFAULT = 5000; // Matches editorConfigurationSchema.ts.
type Status = 'ok' | 'warning' | 'error' | 'unknown';
type CheckId = 'ai-server' | 'extension-host' | 'editor-tokenization' | 'startup-services';
const STARTUP_SERVICES = new Set([
	'frontend-boot', 'nls', 'workbench-modules', 'rust-bridge', 'workbench-services', 'workbench',
	'extension-client', 'extension-providers', 'ai-chat-client', 'extension-supervisor', 'extension-diagnostics',
	'settings-state', 'wasm-runtime', 'textmate', 'logging', 'app-data',
	'highlight-theme-restore', 'highlight-theme-load', 'highlight-grammar-registration', 'highlight-oniguruma',
	'highlight-grammar', 'highlight-palette', 'highlight-first-tokens', 'highlight-worker', 'highlight-worker-theme',
]);
function safeStages(value: unknown): string[] {
	return Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === 'string' && STARTUP_SERVICES.has(v)))].sort() : [];
}
interface Observation { id: CheckId; status: Status; message: string }
export interface SelfCheckReport {
	version: 1;
	checkedAt: string;
	checks: Observation[];
	ai: { state: 'disabled' | 'ready' | 'unavailable' | 'stale'; summary?: string };
	fix?: { key: typeof TOKENIZATION_KEY; value: number };
}
interface Dependencies {
	invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
	read(): unknown;
	write(value: number): Promise<void>;
}

async function bounded<T>(operation: () => Promise<T>, ms = 8000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([Promise.resolve().then(operation), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Diagnostic timeout')), ms); })]);
	} finally { clearTimeout(timer); }
}

export class SelfCheck {
	private startup?: Promise<SelfCheckReport>;
	private active?: Promise<SelfCheckReport>;
	private repairValue: unknown;
	private fixing = false;
	private listeners = new Set<() => void>();
	report?: SelfCheckReport;
	get running() { return !!this.active || this.fixing; }
	constructor(private readonly deps: Dependencies) {}
	listen(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
	private changed() { for (const listener of this.listeners) { try { listener(); } catch { /* UI cannot interrupt diagnostics */ } } }
	start() { return this.startup ??= this.active ?? (this.report ? Promise.resolve(this.report) : this.run()); }
	run(): Promise<SelfCheckReport> {
		if (this.active) { return this.active; }
		if (this.fixing && this.report) { return Promise.resolve(this.report); }
		this.active = this.scan().finally(() => { this.active = undefined; this.changed(); });
		this.changed();
		return this.active;
	}
	private async probe(id: CheckId, command: string, evaluate: (result: Record<string, unknown>) => Observation): Promise<Observation> {
		try {
			const result = await bounded(() => this.deps.invoke(command));
			if (!result || typeof result !== 'object') { throw new Error('Invalid status'); }
			return evaluate(result as Record<string, unknown>);
		} catch { return { id, status: 'unknown', message: '无法读取服务状态，请稍后重新检查。' }; }
	}
	private async scan(): Promise<SelfCheckReport> {
		const trace = startupSpan('self-check-local');
		const checks = await Promise.all([
			this.probe('ai-server', 'server_endpoint', r => ({ id: 'ai-server', status: r.running === true && typeof r.port === 'number' && r.port > 0 ? 'ok' : r.running === false ? 'error' : 'unknown', message: r.running === true && typeof r.port === 'number' && r.port > 0 ? '本地 AI 服务已启动。' : '本地 AI 服务尚未就绪。' })),
			this.probe('extension-host', 'extension_platform_status', r => ({ id: 'extension-host', status: r.running === false ? 'error' : r.running !== true ? 'unknown' : typeof r.totalCrashes === 'number' && r.totalCrashes > 0 ? 'warning' : 'ok', message: r.running !== true ? '扩展服务尚未就绪。' : typeof r.totalCrashes === 'number' && r.totalCrashes > 0 ? '扩展服务曾发生崩溃。' : '扩展服务正在运行。' })),
			this.probe('startup-services', 'self_check_startup_status', r => {
				const failed = safeStages(r.failed), starting = safeStages(r.starting);
				if (failed.length) { return { id: 'startup-services', status: 'error', message: `启动阶段失败：${failed.join(', ')}` }; }
				if (starting.length) { return { id: 'startup-services', status: 'warning', message: `启动阶段尚未完成：${starting.join(', ')}` }; }
				return { id: 'startup-services', status: typeof r.observed === 'number' && r.observed > 0 ? 'ok' : 'unknown', message: typeof r.observed === 'number' && r.observed > 0 ? '已观测的关键启动阶段未发现失败。' : '尚未收到启动阶段状态。' };
			}),
		]);
		let fix: SelfCheckReport['fix'];
		try {
			const value = this.deps.read();
			const valid = value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
			this.repairValue = value;
			if (!valid) { fix = { key: TOKENIZATION_KEY, value: TOKENIZATION_DEFAULT }; }
			checks.push({ id: 'editor-tokenization', status: valid ? 'ok' : 'error', message: valid ? '编辑器用户级语法分词行长度有效。' : '用户级语法分词行长度无效，可恢复内置默认值。' });
		} catch { checks.push({ id: 'editor-tokenization', status: 'unknown', message: '无法读取编辑器设置。' }); }
		if (checks.some(c => c.status === 'error' || c.status === 'unknown')) { trace.failed(); } else { trace.ready(); }
		const result: SelfCheckReport = { version: 1, checkedAt: new Date().toISOString(), checks, ai: { state: 'disabled' }, fix };
		try {
			if (await bounded(() => this.deps.invoke('self_check_ai_enabled')) === true) {
				const aiTrace = startupSpan('self-check-ai');
				try {
					const summary = await bounded(() => this.deps.invoke('self_check_ai_summary', { observations: checks.map(({ id, status }) => ({ id, status })) }), 35000);
					if (typeof summary !== 'string' || !summary.trim()) { throw new Error('No summary'); }
					result.ai = { state: 'ready', summary: summary.slice(0, 4000) };
					aiTrace.ready();
				} catch (error) {
					runtimeErrors.record('self-check.ai', error);
					result.ai = { state: 'unavailable' };
					aiTrace.failed();
				}
			}
		} catch { result.ai = { state: 'unavailable' }; }
		this.report = result;
		return result;
	}
	async applyFix(confirmed: boolean): Promise<boolean> {
		if (!confirmed || this.running || !this.report?.fix) { return false; }
		const trace = startupSpan('self-check-config');
		this.fixing = true;
		this.changed();
		try {
			if (!Object.is(this.deps.read(), this.repairValue)) { trace.failed(); return false; }
			await this.deps.write(TOKENIZATION_DEFAULT);
			if (this.deps.read() !== TOKENIZATION_DEFAULT) { trace.failed(); return false; }
			this.report = { ...this.report, fix: undefined, checks: this.report.checks.map(c => c.id === 'editor-tokenization' ? { ...c, status: 'ok', message: '已恢复内置默认值。' } : c), ai: { state: 'stale' } };
			trace.ready();
			return true;
		} catch { trace.failed(); return false; }
		finally { this.fixing = false; this.changed(); }
	}
}
