import type { IDisposable } from '../../../../base/common/lifecycle.js';

type Request = (params: Record<string, unknown>) => Promise<unknown>;
interface Renderer {
	owner: string;
	id: string;
	mimes: string[];
	source: string;
	messaging: boolean;
	isTrusted: boolean;
}

export interface OutputSlot {
	element: HTMLElement;
	data: Record<string, unknown>;
	metadata?: object;
}

interface NotebookSnapshot {
	uri: string;
	cells: unknown[];
	metadata?: object;
}

// Only this fixed bootstrap and a nonce are put in srcdoc. Neither the
// renderer source nor notebook content is interpolated into the document.
// Each sandbox has an opaque origin and a private port with no IPC access.
const bootstrap = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-@nonce' blob:; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'">
<style>body{margin:0;overflow-wrap:anywhere;color:inherit;font:14px sans-serif}img{max-width:100%}</style>
<div id="output"></div><script nonce="@nonce">
// Imported modules can inherit the bootstrap nonce. Enforce an additional
// blob-only policy before loading any extension code.
const policy = document.createElement('meta');
policy.httpEquiv = 'Content-Security-Policy';
policy.content = "script-src blob:";
document.head.appendChild(policy);
window.addEventListener('message', async function start(event) {
	if (event.source !== parent || !event.ports[0]) return;
	window.removeEventListener('message', start);
	const port = event.ports[0];
	const { renderer, mime, value, metadata, frame, color } = event.data;
	const output = document.getElementById('output');
	const listeners = new Set();
	const controller = new AbortController();
	let api, state;
	const context = {
		workspace: { isTrusted: renderer.isTrusted },
		settings: { lineLimit: 30, outputScrolling: false, outputWordWrap: false, linkifyFilePaths: true },
		onDidChangeSettings() { return { dispose() {} }; },
		getState: () => state,
		setState(data) { state = data; },
		getRenderer: async id => id === renderer.id ? api : undefined
	};
	// Let MessagePort buffer incoming messages during import and activation.
	// Start delivery as soon as a listener is registered, even if activate()
	// awaits a reply before returning its renderer.
	const deliver = ({ data }) => {
		if (data.type === 'message') for (const fn of listeners) fn(data.message);
	};
	if (renderer.messaging) {
		context.onDidReceiveMessage = fn => {
			listeners.add(fn);
			port.onmessage = deliver;
			return { dispose: () => listeners.delete(fn) };
		};
		context.postMessage = message => port.postMessage({ type: 'message', message });
	}
	window.addEventListener('pagehide', () => {
		controller.abort();
		api?.disposeOutputItem?.(frame);
		port.close();
	}, { once: true });
	const url = URL.createObjectURL(new Blob([renderer.source], { type: 'text/javascript' }));
	try {
		output.style.color = color;
		const module = await import(url);
		api = await module.activate(context);
		const text = typeof value === 'string' ? value : JSON.stringify(value);
		const bytes = mime.startsWith('image/') && mime !== 'image/svg+xml'
			? Uint8Array.from(atob(text), ch => ch.charCodeAt(0)) : new TextEncoder().encode(text);
		const item = { id: frame, mime, metadata, data: () => bytes,
			text: () => text, json: () => JSON.parse(text), blob: () => new Blob([bytes], { type: mime }) };
		await api.renderOutputItem(item, output, controller.signal);
		port.onmessage = deliver;
		const resize = () => port.postMessage({ type: 'height', height: document.body.scrollHeight });
		new ResizeObserver(resize).observe(document.body);
		resize();
	} catch {
		port.postMessage({ type: 'failure' });
	} finally { URL.revokeObjectURL(url); }
});
</script>`;

const frames = new Map<string, MessagePort>();
const views = new Set<() => void>();
let request: Request | undefined;

function mount(snapshot: NotebookSnapshot, slot: OutputSlot, renderer: Renderer, mime: string, invoke: Request): IDisposable {
	const frame = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
	const element = slot.element;
	const fallback = Array.from(element.childNodes);
	const iframe = document.createElement('iframe');
	iframe.setAttribute('sandbox', 'allow-scripts');
	iframe.title = renderer.id;
	iframe.className = 'notebook-output';
	iframe.hidden = true;
	const channel = new MessageChannel();
	const port = channel.port1;
	const timer = setTimeout(dispose, 15000);
	let closed = false;
	let attached = false;
	function detach() {
		void invoke({ op: 'rendererDetach', frame }).catch(() => undefined);
	}
	function dispose() {
		if (closed) { return; }
		closed = true;
		clearTimeout(timer);
		frames.delete(frame);
		if (attached) { detach(); }
		port.close();
		iframe.remove();
		element.replaceChildren(...fallback);
	}
	port.onmessage = ({ data }) => {
		if (closed) { return; }
		if (data?.type === 'height' && Number.isFinite(data.height)) {
			clearTimeout(timer);
			if (iframe.hidden) {
				for (const node of fallback) { node.remove(); }
				iframe.hidden = false;
			}
			iframe.height = String(Math.min(4096, Math.max(24, Math.ceil(data.height))));
		} else if (data?.type === 'message' && attached) {
			void invoke({ op: 'rendererMessage', frame, message: data.message }).catch(() => undefined);
		} else if (data?.type === 'failure') { dispose(); }
	};
	iframe.addEventListener('load', async () => {
		if (closed) { return; }
		try {
			if (renderer.messaging) {
				attached = await invoke({ op: 'rendererAttach', ...snapshot, frame, owner: renderer.owner, id: renderer.id }) === true;
				if (closed) { if (attached) { detach(); } return; }
				if (!attached) { dispose(); return; }
				frames.set(frame, port);
			}
			const raw = slot.data[mime];
			const value = Array.isArray(raw) && !mime.endsWith('json') ? raw.join('') : raw;
			iframe.contentWindow?.postMessage({ renderer, frame, mime, value, metadata: slot.metadata, color: getComputedStyle(element).color }, '*', [channel.port2]);
		} catch { dispose(); }
	}, { once: true });
	iframe.srcdoc = bootstrap.replaceAll('@nonce', frame);
	element.append(iframe);
	return { dispose };
}

export const notebookRenderers = {
	connect(invoke: Request): IDisposable {
		request = invoke;
		for (const refresh of views) { refresh(); }
		return { dispose() {
			if (invoke === request) {
				request = undefined;
				for (const refresh of views) { refresh(); }
			}
		} };
	},
	deliver(frame: string, message: unknown): boolean {
		const port = frames.get(frame);
		if (!port) { return false; }
		port.postMessage({ type: 'message', message });
		return true;
	},
	render(snapshot: NotebookSnapshot, outputs: OutputSlot[]): IDisposable {
		const mimes = [...new Set(outputs.flatMap(slot => Object.keys(slot.data)))];
		const mounted: IDisposable[] = [];
		let revision = 0;
		function clear() {
			revision++;
			for (const item of mounted.splice(0)) { item.dispose(); }
		}
		function refresh() {
			clear();
			const invoke = request;
			if (!invoke || !mimes.length) { return; }
			const current = revision;
			void invoke({ op: 'renderers', mimes }).then(result => {
				if (revision !== current || !Array.isArray(result)) { return; }
				const renderers = result as Renderer[];
				for (const slot of outputs) {
					const mime = Object.keys(slot.data).find(m => renderers.some(r => r.mimes.includes(m)));
					const renderer = renderers.find(r => mime && r.mimes.includes(mime));
					if (renderer && mime) { mounted.push(mount(snapshot, slot, renderer, mime, invoke)); }
				}
			}).catch(() => { /* Keep fallback output if the extension host is unavailable. */ });
		}
		views.add(refresh);
		refresh();
		return { dispose() { views.delete(refresh); clear(); } };
	}
};
