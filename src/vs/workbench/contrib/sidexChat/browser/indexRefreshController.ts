interface IndexTransport { build(root: string): Promise<unknown>; refresh(root: string): Promise<unknown> }

export class IndexRefreshController {
	private root: string | undefined;
	private operation: Promise<unknown> = Promise.resolve();
	private refreshJob: Promise<void> | undefined;
	private disposed = false;
	constructor(private readonly transport: IndexTransport) {}
	async activate(root: string): Promise<void> {
		if (this.disposed || this.root === root) { return; }
		this.root = root;
		this.refreshJob = undefined;
		this.operation = this.operation.catch(() => {}).then(() => this.transport.build(root));
		try { await this.operation; } catch (error) { if (this.root === root) { this.root = undefined; } throw error; }
	}
	refresh(): Promise<void> {
		if (this.disposed || !this.root) { return Promise.resolve(); }
		if (this.refreshJob) { return this.refreshJob; }
		const root = this.root;
		const job = this.operation.then(async () => { if (!this.disposed && this.root === root) { await this.transport.refresh(root); } });
		this.operation = job.catch(() => {});
		this.refreshJob = job;
		const clear = () => { if (this.refreshJob === job) { this.refreshJob = undefined; } };
		job.then(clear, clear);
		return job;
	}
	dispose(): void { this.disposed = true; this.root = undefined; }
}
