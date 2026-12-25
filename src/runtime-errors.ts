// Only fixed identifiers cross the logging bridge. Never retain errors, paths, URLs or stacks.
export const operations = {
	'window.error': '窗口脚本异常',
	'window.rejection': '未处理的异步异常',
	'window.boot': '启动工作台',
	'window.command': '执行菜单命令',
	'file.stat': '读取文件属性',
	'file.list': '列出目录',
	'file.read': '读取文件',
	'file.write': '保存文件',
	'file.mkdir': '创建目录',
	'file.delete': '删除文件',
	'file.rename': '重命名文件',
	'extension.bootstrap': '启动扩展宿主',
	'extension.connect': '连接扩展宿主',
	'extension.handshake': '扩展宿主握手',
	'extension.message': '处理扩展消息',
	'extension.install': '加载新安装的扩展',
	'terminal.spawn': '启动终端',
	'terminal.write': '写入终端',
	'debug.spawn': '启动调试适配器',
	'debug.send': '发送调试消息',
	'update.bootstrap': '初始化更新服务',
	'update.actions': '检查 Actions 更新',
	'update.release': '检查 Release 更新',
	'update.download': '下载更新',
	'update.apply': '应用更新',
	'update.install': '安装并重启',
	'self-check.ai': '自检 AI 分析',
	'self-check.export': '导出自检报告',
} as const;

export const reasons = {
	permission: '权限不足，检查系统授权和文件访问权限',
	'not-found': '找不到文件或程序，检查路径和安装状态',
	'disk-full': '存储空间不足，检查可用空间和配额',
	timeout: '请求超时，检查服务状态和网络连接',
	network: '连接失败，检查服务、网络和代理',
	'rate-limit': '请求受限，请稍后重试',
	unauthorized: '身份验证失败，检查登录状态',
	forbidden: '访问被拒绝，检查访问权限和请求限额',
	signature: '签名验证失败，检查更新来源及安装包完整性',
	'invalid-data': '数据格式异常，检查服务版本和响应格式',
	'type-error': '类型错误，检查开发者工具控制台',
	unknown: '原因未确定，按时间对照其他日志',
} as const;

type Operation = keyof typeof operations;
type Reason = keyof typeof reasons;
interface Report { operation: Operation; reason: Reason }
interface Entry extends Report { time: number; first: number; count: number }

function classify(error: unknown): Reason | undefined {
	try {
		const obj = error as { name?: unknown; message?: unknown; code?: unknown; status?: unknown };
		const message = typeof error === 'string' ? error : obj?.message;
		const code = obj?.code;
		const text = (typeof code === 'string' ? code.slice(0, 64) : '') + ' ' + (typeof message === 'string' ? message.slice(0, 2048) : '');
		const status = obj?.status ?? code ?? '';
		const http = /(?:^|\bhttp(?:\/\d(?:\.\d)?)?|\bstatus(?: code)?)[:= ]*(401|403|429)\b/i.exec(text)?.[1];
		if (obj?.name === 'AbortError' || obj?.name === 'Canceled' || obj?.name === 'CancellationError' || /^cancel(l?ed|lationerror)$/i.test(text.trim())) { return undefined; }
		if (/\b(EACCES|EPERM|PermissionDenied)\b|permission denied|operation not permitted|access is denied|os error (1|13)\b/i.test(text)) { return 'permission'; }
		if (/ENOSPC|disk full|no space left|os error (28|112)\b/i.test(text)) { return 'disk-full'; }
		if (/ETIMEDOUT|timed? ?out|deadline exceeded/i.test(text)) { return 'timeout'; }
		if (status === 429 || status === '429' || http === '429' || /rate limit|too many requests/i.test(text)) { return 'rate-limit'; }
		if (status === 401 || status === '401' || http === '401' || /unauthorized/i.test(text)) { return 'unauthorized'; }
		if (status === 403 || status === '403' || http === '403' || /forbidden/i.test(text)) { return 'forbidden'; }
		if (/signature|签名/i.test(text)) { return 'signature'; }
		if (/ENOENT|no such file|not found|os error 2\b|cannot find the file/i.test(text)) { return 'not-found'; }
		if (/ECONN|ENOTFOUND|network|connection (closed|refused|reset)|failed to fetch|offline/i.test(text)) { return 'network'; }
		if (obj?.name === 'SyntaxError' || /invalid (data|response)/i.test(text)) { return 'invalid-data'; }
		if (obj?.name === 'TypeError') { return 'type-error'; }
	} catch { /* A rejected value can have throwing getters. */ }
	return 'unknown';
}

export class RuntimeErrors {
	private readonly history: Entry[] = [];

	constructor(private readonly send: (report: Report) => unknown, private readonly now = Date.now) {}

	record(operation: Operation, error: unknown): void {
		if (!Object.hasOwn(operations, operation)) { return; }
		const reason = classify(error);
		if (!reason) { return; }
		const time = this.now();
		const index = this.history.findIndex(item => item.operation === operation && item.reason === reason
			&& time >= item.first && time - item.first < 10000);
		if (index >= 0) {
			const [previous] = this.history.splice(index, 1);
			this.history.unshift({ ...previous, time, count: previous.count + 1 });
			return;
		}
		this.history.unshift({ operation, reason, time, first: time, count: 1 });
		if (this.history.length > 100) { this.history.pop(); }
		try {
			void Promise.resolve(this.send({ operation, reason })).catch(() => {});
		} catch { /* Logging must not mask the original failure. */ }
	}

	search(query: string): readonly Readonly<Entry>[] {
		const term = query.trim().toLowerCase();
		return this.history.filter(({ operation, reason }) =>
			[operation, reason, operations[operation], reasons[reason]].some(text => text.toLowerCase().includes(term)));
	}
}

export const runtimeErrors = new RuntimeErrors(report => {
	const bridge = (globalThis as { __TAURI_INTERNALS__?: { invoke(command: string, args: Report): Promise<unknown> } }).__TAURI_INTERNALS__;
	console.error(`[SideXError] operation=${report.operation} reason=${report.reason}`);
	return bridge?.invoke('runtime_error_report', report);
});

export function installErrorListeners(target: Window, log = runtimeErrors): void {
	target.addEventListener('error', event => log.record('window.error', event.error ?? event.message));
	target.addEventListener('unhandledrejection', event => log.record('window.rejection', event.reason));
}
