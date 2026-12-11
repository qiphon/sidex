// WebKit can commit printable text without a keypress. xterm 5 ignores the
// subsequent composed input event while it considers a keydown outstanding.
export class WebKitTerminalInput {
	private pending = false;
	private handled = false;
	private deadKeyPending = false;

	keyDown(): void {
		this.pending = true;
		this.handled = false;
	}

	keyHandled(): void {
		this.handled = true;
	}

	reset(endComposition = false): void {
		this.pending = false;
		if (endComposition) {
			this.deadKeyPending = false;
		}
	}

	// Ordinary printable keys have their final text on keydown. WKWebView
	// can omit the later keypress and text events, especially with overlapping
	// keystrokes. Leave IME, Option, and control keys to the normal handlers.
	sendPrintableKey(event: KeyboardEvent, send: (text: string) => void): boolean {
		if (event.type !== 'keydown') {
			return false;
		}
		if (event.key === 'Dead') {
			this.deadKeyPending = true;
			return false;
		}
		if (event.defaultPrevented || !event.cancelable ||
			event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey ||
			!/^[ -~]$/.test(event.key)) {
			return false;
		}
		if (this.deadKeyPending) {
			this.deadKeyPending = false;
			return false;
		}
		this.keyHandled();
		event.preventDefault();
		send(event.key);
		return true;
	}

	beforeInput(event: InputEvent, send: (text: string) => void): void {
		if (!this.pending || event.defaultPrevented || !event.cancelable || event.isComposing ||
			event.inputType !== 'insertText' || !event.data) {
			return;
		}
		this.reset(true);
		event.preventDefault();
		if (!this.handled) {
			send(event.data);
		}
	}
}

// A WebKit IME can leave xterm's composition helper waiting for text even
// though Control+C is a terminal control character with no text commit.
export function handleMacTerminalInterrupt(event: KeyboardEvent, send: (data: string) => void): boolean {
	if (!event.ctrlKey || event.shiftKey || event.metaKey || event.altKey ||
		!(event.key.toLowerCase() === 'c' || (event.keyCode === 229 && event.code === 'KeyC')) ||
		(event.type !== 'keydown' && event.type !== 'keypress')) {
		return false;
	}
	event.preventDefault();
	event.stopPropagation();
	if (event.type === 'keydown') {
		send('\x03');
	}
	return true;
}
