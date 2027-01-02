import './notebook.css';
import { notebookRenderers, type OutputSlot } from './notebookRenderers.js';
import { cellStatus, type CellStatusItem } from '../common/cellStatus.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Dimension } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Disposable, IReference, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { basename } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IResolvedTextEditorModel, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditorExtensions, IEditorOpenContext, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorResolverService, RegisteredEditorPriority } from '../../../services/editor/common/editorResolverService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';

const id = 'sidex.ipynb';
type Text = string | string[];
type Output = { output_type: string; data?: Record<string, Text>; text?: Text; traceback?: Text; name?: string; metadata?: object };
type Cell = { cell_type: string; source: Text; metadata: object; outputs?: Output[]; execution_count?: number | null };
type Notebook = { cells: Cell[]; metadata?: { language_info?: { name: string } } };
type Kernel = { key: string; label: string; preferred?: boolean };
type Execution = { outputs: { mime: string; value: string }[][]; order?: number; success?: boolean };
const flatten = (text: Text = '') => Array.isArray(text) ? text.join('') : text;

function cellData(notebook: Notebook) {
	return notebook.cells.map(c => ({
		value: flatten(c.source), metadata: c.metadata, kind: c.cell_type === 'code' ? 2 : 1,
		languageId: c.cell_type === 'code' ? notebook.metadata?.language_info?.name ?? 'python' : 'markdown'
	}));
}

function toOutputs(result: Execution): Output[] {
	return result.outputs.flatMap(items => {
		const output: Output[] = [];
		const data: Record<string, string> = Object.create(null);
		for (const { mime, value } of items) {
			const stream = /^application\/vnd.code.notebook.(stdout|stderr)$/.exec(mime);
			if (stream) { output.push({ output_type: 'stream', name: stream[1], text: value }); }
			else if (mime === 'application/vnd.code.notebook.error') {
				const error = JSON.parse(value);
				output.push({ output_type: 'error', ename: error.name, evalue: error.message, traceback: [error.stack ?? error.message] } as Output);
			} else { data[mime] = (data[mime] ?? '') + value; }
		}
		if (Object.keys(data).length) { output.push({ output_type: 'display_data', data, metadata: {} }); }
		return output;
	});
}

// The JSON text model stays authoritative so save, conflict detection and dirty tracking are shared with the text editor.
class NotebookInput extends EditorInput {
	override get typeId() { return id + '.input'; }
	override get editorId() { return id; }
	private reference?: IReference<IResolvedTextEditorModel>;
	kernel?: Kernel;
	constructor(readonly resource: URI, @ITextModelService private readonly resolver: ITextModelService, @ITextFileService private readonly files: ITextFileService,
		@ICommandService commands: ICommandService) {
		super();
		this._register(this.onWillDispose(() => {
			void cellStatus.request({ op: 'cellStatusClose', uri: resource.toString() }).catch(() => undefined);
			if (this.kernel) {
				void commands.executeCommand('_sidex.kernel', { op: 'close', key: this.kernel.key, uri: resource.toString() }).catch(() => undefined);
			}
		}));
		this._register(files.files.onDidChangeDirty(m => {
			if (m.resource.toString() === resource.toString()) { this._onDidChangeDirty.fire(); }
		}));
	}
	override getName() { return basename(this.resource); }
	override matches(other: EditorInput | IUntypedEditorInput) {
		return other instanceof NotebookInput && this.resource.toString() === other.resource.toString();
	}
	override isDirty() { return this.files.isDirty(this.resource); }
	override async save() { return await this.files.save(this.resource) ? this : undefined; }
	override async revert() { await this.files.revert(this.resource); }
	async model() {
		if (!this.reference) {
			const ref = await this.resolver.createModelReference(this.resource);
			if (this.isDisposed()) { ref.dispose(); throw new Error('Notebook closed'); }
			if (this.reference) { ref.dispose(); } else { this.reference = this._register(ref); }
		}
		return this.reference.object.textEditorModel;
	}
}

function button(label: string, run: () => void) {
	const element = document.createElement('button');
	element.textContent = label;
	element.onclick = run;
	return element;
}

class NotebookPane extends EditorPane {
	private container!: HTMLElement;
	private readonly listener = this._register(new MutableDisposable());
	private readonly outputs = this._register(new MutableDisposable());
	private selection = 0;
	private kernel?: Kernel;
	private running = false;
	private commit = false;
	private refresh?: () => void;
	private readonly statusScheduler = this._register(new RunOnceScheduler(() => this.refreshStatus?.(), 160));
	private refreshStatus?: () => void;
	constructor(group: IEditorGroup, @ITelemetryService telemetry: ITelemetryService, @IThemeService theme: IThemeService,
		@IStorageService storage: IStorageService, @ICommandService private readonly commands: ICommandService,
		@IQuickInputService private readonly quick: IQuickInputService, @INotificationService private readonly notices: INotificationService) {
		super(id, group, telemetry, theme, storage);
		this._register(cellStatus.onDidChange(() => this.statusScheduler.schedule()));
	}
	protected createEditor(parent: HTMLElement) {
		this.container = document.createElement('div');
		this.container.className = 'sidex-notebook';
		this.container.onscroll = () => { if (cellStatus.available) { this.statusScheduler.schedule(); } };
		parent.appendChild(this.container);
	}
	layout(dim: Dimension) { this.container.style.height = dim.height + 'px'; }
	override clearInput() { this.refreshStatus = this.refresh = undefined; this.listener.clear(); this.outputs.clear(); this.container.replaceChildren(); super.clearInput(); }
	override async setInput(input: NotebookInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken) {
		await super.setInput(input, options, context, token);
		const model = await input.model();
		if (token.isCancellationRequested || input !== this.input) { return; }
		this.selection = 0;
		// Activate onNotebook contributions as soon as the notebook is opened.
		void this.commands.executeCommand('_sidex.kernel', { op: 'kernels' }).catch(() => undefined);
		this.kernel = input.kernel;
		this.running = false;
		const render = () => {
			if (this.commit) { return; }
			try {
				const notebook: Notebook = JSON.parse(model.getValue());
				if (!Array.isArray(notebook.cells)) { throw new Error('Invalid cells'); }
				this.render(notebook);
			} catch { this.outputs.clear(); this.container.textContent = '无法读取 Notebook。请使用“重新打开方式 → 文本编辑器”检查 JSON。'; }
		};
		this.refresh = render;
		this.listener.value = model.onDidChangeContent(render);
		render();
	}
	private async chooseKernel(force = false) {
		const input = this.input;
		const list = await this.commands.executeCommand<Kernel[]>('_sidex.kernel', { op: 'kernels', uri: input?.resource?.toString() });
		if (this.input !== input) { return; }
		if (!list.length) { throw new Error('未发现可用内核，请先启用提供 Jupyter 控制器的扩展。'); }
		if (!force && this.kernel && list.some(k => k.key === this.kernel?.key)) { return this.kernel; }
		const preferred = list.filter(k => k.preferred);
		const choice = list.length === 1 ? list[0] : !force && preferred.length === 1 ? preferred[0] : await this.quick.pick(list, { placeHolder: '选择 Notebook 内核' });
		if (this.input !== input) { return; }
		if (choice) { this.kernel = choice; }
		return choice;
	}
	private update(model: Awaited<ReturnType<NotebookInput['model']>>, value: Notebook) {
		this.commit = true;
		try {
			model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: JSON.stringify(value, null, 1) + '\n' }], () => null);
		} finally { this.commit = false; }
	}
	async execute(index = this.selection) {
		const input = this.input;
		if (!(input instanceof NotebookInput) || this.running) { return; }
		this.running = true;
		try {
			const kernel = await this.chooseKernel();
			if (!kernel || input !== this.input) { return; }
			const model = await input.model();
			const notebook: Notebook = JSON.parse(model.getValue());
			if (notebook.cells[index]?.cell_type !== 'code') { this.notices.info('请选择一个代码单元格'); return; }
			if (input !== this.input) { return; }
			input.kernel = kernel;
			const version = model.getVersionId();
			this.render(notebook);
			const result = await this.commands.executeCommand<Execution>('_sidex.kernel', {
				op: 'run', key: kernel.key, uri: input.resource.toString(), index, metadata: notebook.metadata,
				cells: cellData(notebook)
			});
			if (model.isDisposed() || input.isDisposed() || version !== model.getVersionId()) { throw new Error('执行期间文件已更改，未覆盖新内容。'); }
			const cell = notebook.cells[index];
			cell.execution_count = result.order ?? null;
			cell.outputs = toOutputs(result);
			this.update(model, notebook);
			if (result.success === false) { this.notices.warn('单元格执行失败或已中断'); }
		} catch (error) {
			this.notices.error(String(error));
		} finally {
			if (this.input === input) {
				this.running = false;
				this.refresh?.();
			}
		}
	}
	private render(notebook: Notebook) {
		const input = this.input as NotebookInput;
		const scroll = this.container.scrollTop;
		const choose = button(this.kernel?.label || '选择内核', () => void this.chooseKernel(true).then(k => {
			if (k && this.input === input) { choose.textContent = k.label; }
		}).catch(e => this.notices.error(String(e))));
		choose.disabled = this.running;
		this.outputs.clear();
		this.container.replaceChildren(choose);
		if (this.running && this.kernel) {
			this.container.append(button('中断执行', () => void this.commands.executeCommand('_sidex.kernel', {
				op: 'interrupt', key: this.kernel?.key, uri: input.resource.toString()
			}).catch(e => this.notices.error(String(e)))));
		}
		const bars: HTMLElement[] = [];
		const outputs: OutputSlot[] = [];
		notebook.cells.forEach((cell, index) => {
			const row = document.createElement('section');
			const code = cell.cell_type === 'code';
			if (code) {
				const run = button('▷ 运行  [' + (cell.execution_count ?? ' ') + ']', () => { this.selection = index; void this.execute(index); });
				run.className = 'cell-run';
				run.disabled = this.running;
				row.append(run);
			}
			const source = document.createElement('textarea');
			source.value = flatten(cell.source);
			source.spellcheck = false;
			source.readOnly = this.running;
			source.rows = Math.min(24, Math.max(2, source.value.split('\n').length));
			source.setAttribute('aria-label', (code ? 'Code ' : 'Markdown ') + (index + 1));
			source.onfocus = () => { this.selection = index; };
			source.oninput = async () => {
				const model = await input.model();
				if (!source.isConnected || this.input !== input) { return; }
				cell.source = source.value;
				this.update(model, notebook);
				if (cellStatus.available) { this.statusScheduler.schedule(); }
			};
			source.onkeydown = event => {
				if (code && event.key === 'Enter' && event.shiftKey) { event.preventDefault(); void this.execute(index); }
			};
			const bar = document.createElement('div');
			bar.className = 'cell-status';
			bars.push(bar);
			row.append(source, bar);
			for (const output of cell.outputs ?? []) {
				const element = document.createElement('div');
				const mime = ['image/png', 'image/jpeg'].find(m => output.data?.[m]);
				if (mime) {
					const img = document.createElement('img');
					img.src = 'data:' + mime + ';base64,' + flatten(output.data?.[mime]);
					element.append(img);
				} else {
					const text = document.createElement('pre');
					text.textContent = flatten(output.text ?? output.traceback ?? output.data?.['text/plain'] ?? JSON.stringify(output.data));
					element.append(text);
				}
				if (output.data) { outputs.push({ element, data: output.data, metadata: output.metadata }); }
				row.append(element);
			}
			this.container.append(row);
		});
		if (outputs.length && !this.running) {
			this.outputs.value = notebookRenderers.render({ uri: input.resource.toString(), cells: cellData(notebook), metadata: notebook.metadata }, outputs);
		}
		this.container.scrollTop = scroll;
		let version = 0;
		const refresh = async () => {
			const current = ++version;
			if (!cellStatus.available || this.running) {
				for (const bar of bars) { bar.replaceChildren(); }
				return;
			}
			const { top, bottom } = this.container.getBoundingClientRect();
			const indices = bars.flatMap((bar, i) => {
				const rect = bar.parentElement!.getBoundingClientRect();
				return rect.bottom >= top && rect.top <= bottom ? [i] : [];
			});
			if (!indices.length) { return; }
			const uri = input.resource.toString();
			const items = await cellStatus.request({ op: 'cellStatus', uri, indices, cells: cellData(notebook), metadata: notebook.metadata }) as CellStatusItem[];
			if (!items || this.refreshStatus !== schedule || current !== version) { return; }
			for (const bar of bars) { bar.replaceChildren(); }
			for (const item of items.sort((a, b) => (a.alignment - b.alignment) || (b.priority ?? 0) - (a.priority ?? 0))) {
				const bar = bars[item.index];
				if (!bar) { continue; }
				const node = item.handle === undefined ? document.createElement('span') : button(item.text, () => {
					void cellStatus.request({ op: 'cellStatusOpen', uri, handle: item.handle }).catch(e => this.notices.error(String(e)));
				});
				node.textContent = item.text;
				if (item.tooltip) { node.title = item.tooltip; }
				if (item.ariaLabel) { node.setAttribute('aria-label', item.ariaLabel); }
				if (item.alignment === 2 && !bar.querySelector('.right')) { node.className = 'right'; }
				bar.append(node);
			}
		};
		const schedule = () => { void refresh().catch(e => console.warn('[Notebook] Cell status request failed', e)); };
		this.refreshStatus = schedule;
		if (cellStatus.available) { this.statusScheduler.schedule(); }
	}
}

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(NotebookPane, id, localize('ipynb', 'Notebook')), [new SyncDescriptor(NotebookInput)]
);

class NotebookContribution extends Disposable {
	constructor(@IEditorResolverService resolver: IEditorResolverService, @IInstantiationService instantiation: IInstantiationService) {
		super();
		this._register(resolver.registerEditor('*.ipynb', {
			id, label: 'SideX Notebook', priority: RegisteredEditorPriority.builtin
		}, { canSupportResource: uri => uri.scheme === 'file' }, {
			createEditorInput: ({ resource }) => ({ editor: instantiation.createInstance(NotebookInput, resource) })
		}));
	}
}
registerWorkbenchContribution2('sidex.notebook.editor', NotebookContribution, WorkbenchPhase.BlockStartup);
registerAction2(class extends Action2 {
	constructor() { super({ id: 'notebook.cell.execute', title: localize2('runCell', 'Notebook: Execute Cell'), f1: true }); }
	run(accessor: ServicesAccessor) {
		const pane = accessor.get(IEditorService).activeEditorPane;
		if (pane instanceof NotebookPane) { return pane.execute(); }
	}
});
