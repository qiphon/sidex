export class TerminalInputQueue {
	private pending = '';
	private writing = false;
	private closed = false;

	constructor(private readonly write: (data: string) => Promise<unknown>, private readonly onError: () => void) {}

	input(data: string): void {
		if (this.closed || !data) { return; }
		this.pending += data;
		if (!this.writing) { void this.flush(); }
	}

	close(): void {
		this.closed = true;
		this.pending = '';
	}

	private async flush(): Promise<void> {
		this.writing = true;
		try {
			while (this.pending) {
				const data = this.pending;
				this.pending = '';
				await this.write(data);
			}
		} catch {
			if (!this.closed) { this.onError(); }
		} finally {
			this.writing = false;
			if (this.pending) { void this.flush(); }
		}
	}
}
