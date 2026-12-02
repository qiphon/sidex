/** At most one capability request runs at any time. Activation events arriving
 * during a request cause a single subsequent refresh, not one query per event. */
export class ProviderRequestQueue {
	private running: Promise<void> | undefined;
	private dirty = false;

	run(work: () => Promise<void>): Promise<void> {
		if (this.running) {
			this.dirty = true;
			return this.running;
		}
		this.running = (async () => {
			do {
				this.dirty = false;
				await work();
			} while (this.dirty);
		})().finally(() => {
			this.running = undefined;
		});
		return this.running;
	}
}
