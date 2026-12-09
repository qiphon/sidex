export function terminalShellArgs(shell: string | undefined, args: string | string[] | undefined, macOS: boolean): string[] | undefined {
	if (macOS && shell?.split('/').pop() === 'zsh' && (!args || args.length === 0)) {
		return ['-l'];
	}
	return typeof args === 'string' ? [args] : args;
}
