type RunGit = (args: string[]) => Promise<string>;

export interface GitCheckoutRef {
	id: string;
	kind: 'local' | 'remote' | 'tag';
	name: string;
	current: boolean;
	upstream: string;
	hash: string;
	date: string;
	author: string;
	subject: string;
}

export async function listCheckoutRefs(run: RunGit): Promise<GitCheckoutRef[]> {
	// Keep the namespace even when a branch and a tag have the same short name.
	const output = await run([
		'for-each-ref', '--sort=-creatordate',
		'--format=%(refname)%00%(symref)%00%(HEAD)%00%(upstream)%00%(objectname:short)%00%(creatordate:relative)%00%(authorname)%00%(subject)',
		'refs/heads', 'refs/remotes', 'refs/tags'
	]);
	const refs: GitCheckoutRef[] = [];
	for (const line of output.split(/\r?\n/)) {
		const [id, symbolic, head, upstream, hash, date, author, subject] = line.split('\0');
		const match = /^refs\/(heads|remotes|tags)\/(.+)$/.exec(id);
		if (!match || symbolic) {
			continue;
		}
		const kind = match[1] === 'heads' ? 'local' : match[1] === 'remotes' ? 'remote' : 'tag';
		refs.push({ id, kind, name: match[2], current: head === '*', upstream, hash, date, author, subject });
	}
	return refs;
}

export function validateCheckoutArgument(value: string): string {
	if (!value || value.startsWith('-')) {
		throw new Error(`Invalid Git checkout argument: ${value}`);
	}
	return value;
}

export async function checkoutRef(run: RunGit, target: string, refs?: readonly GitCheckoutRef[]): Promise<void> {
	refs ??= await listCheckoutRefs(run);
	const ref = refs.find(r => r.id === target) ?? refs.find(r => r.id === `refs/heads/${target}`) ?? refs.find(r => r.name === target);
	if (!ref) {
		throw new Error(`Git branch or tag not found: ${target}`);
	}

	// A trailing separator prevents checkout from restoring a file if the ref disappears.
	if (ref.kind === 'tag') {
		await run(['checkout', '--detach', ref.id, '--']);
		return;
	}
	if (ref.kind === 'remote') {
		const tracking = refs.find(r => r.kind === 'local' && r.upstream === ref.id);
		if (!tracking) {
			await run(['checkout', '--track', ref.id, '--']);
			return;
		}
		await run(['checkout', validateCheckoutArgument(tracking.name), '--']);
		return;
	}
	await run(['checkout', validateCheckoutArgument(ref.name), '--']);
}
