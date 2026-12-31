/*---------------------------------------------------------------------------------------------
 * Coordinate automatic scans within one workbench window. User requests bypass this queue.
 *--------------------------------------------------------------------------------------------*/

import { TimeoutTimer } from '../../../base/common/async.js';
import { onUnexpectedError } from '../../../base/common/errors.js';
import { Disposable, IDisposable, toDisposable } from '../../../base/common/lifecycle.js';

interface Scan {
	readonly kind: 'git' | 'index';
	readonly deadline: number;
	readonly run: () => Promise<void> | void;
}

const quietMs = 600;
const activityEvents = ['keydown', 'input', 'pointerdown', 'wheel'];

export class WorkspaceStartup extends Disposable {
	private readonly timer = this._register(new TimeoutTimer());
	private readonly pending = new Set<Scan>();
	private ready = false;
	private quietUntil = 0;
	private busy = 0;

	constructor(private readonly target: EventTarget) {
		super();
	}

	private readonly onActivity = () => {
		// Recheck the deadline when the timer fires instead of resetting a timer per keystroke.
		this.quietUntil = performance.now() + quietMs;
	};

	restored(): void {
		this.ready = true;
		this.onActivity();
		this.plan();
	}

	/** Watch registrations and explicit scans have already started. Only background work waits. */
	async track<T>(operation: Promise<T>): Promise<T> {
		this.busy++;
		try {
			return await operation;
		} finally {
			this.busy--;
			this.plan();
		}
	}

	schedule(kind: Scan['kind'], run: Scan['run']): IDisposable {
		if (this._store.isDisposed) { return Disposable.None; }
		const scan = { kind, run, deadline: performance.now() + (kind === 'git' ? 4500 : 12000) };
		if (!this.pending.size) {
			this.onActivity();
			for (const name of activityEvents) {
				this.target.addEventListener(name, this.onActivity, { capture: true, passive: true });
			}
		}
		this.pending.add(scan);
		this.plan();
		return toDisposable(() => this.remove(scan));
	}

	private remove(scan: Scan): void {
		if (!this.pending.delete(scan)) { return; }
		if (!this.pending.size) {
			this.timer.cancel();
			for (const name of activityEvents) {
				this.target.removeEventListener(name, this.onActivity, true);
			}
		} else {
			this.plan();
		}
	}

	private plan(): void {
		if (!this.pending.size) { return; }
		let next = this.ready && !this.busy ? this.quietUntil : Infinity;
		for (const scan of this.pending) {
			next = Math.min(next, scan.deadline);
		}
		this.timer.cancelAndSet(() => this.drain(), Math.max(0, Math.ceil(next - performance.now())));
	}

	private drain(): void {
		const now = performance.now();
		const tasks = [...this.pending];
		// Deadlines also cover delayed restoration, a hung IPC request or sustained activity.
		let next = tasks.find(scan => scan.deadline <= now);
		if (!next && this.ready && !this.busy && this.quietUntil <= now) {
			next = tasks.find(scan => scan.kind === 'git') ?? tasks[0];
		}
		if (!next) { this.plan(); return; }
		this.busy++;
		this.remove(next);
		void this.execute(next);
	}

	private async execute(scan: Scan): Promise<void> {
		try {
			await scan.run();
		} catch (error) {
			onUnexpectedError(error);
		} finally {
			this.busy--;
			this.onActivity();
			this.plan();
		}
	}

	override dispose(): void {
		for (const scan of this.pending) { this.remove(scan); }
		super.dispose();
	}
}

export const workspaceStartup = new WorkspaceStartup(globalThis);

/** Timer lateness also works in WebKit without the Long Tasks API. Only log visible startup. */
export function observeStartupDelays(document: Document, report: (ms: number) => void, now = () => performance.now()): IDisposable {
	const interval = 200;
	let last = now();
	const end = last + 15000;
	const reset = () => { last = now(); };
	document.addEventListener('visibilitychange', reset);
	const timer = setInterval(() => {
		const current = now();
		const late = current - last - interval;
		if (last < end && !document.hidden && late >= 100) {
			report(Math.round(late));
		}
		last = current;
		if (current >= end) { handle.dispose(); }
	}, interval);
	const handle = toDisposable(() => {
		clearInterval(timer);
		document.removeEventListener('visibilitychange', reset);
	});
	return handle;
}
