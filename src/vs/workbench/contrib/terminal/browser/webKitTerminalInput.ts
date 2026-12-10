// WebKit can commit printable text without a keypress. xterm 5 ignores the
// subsequent composed input event while it considers a keydown outstanding.
export class WebKitTerminalInput {
	private pending = false;
	private handled = false;

	keyDown(): void {
		this.pending = true;
		this.handled = false;
	}

	keyHandled(): void {
		this.handled = true;
	}

	reset(): void {
		this.pending = false;
	}

	beforeInput(event: InputEvent, send: (text: string) => void): void {
		if (!this.pending || event.defaultPrevented || !event.cancelable || event.isComposing ||
			event.inputType !== 'insertText' || !event.data) {
			return;
		}
		this.reset();
		event.preventDefault();
		if (!this.handled) {
			send(event.data);
		}
	}
}
