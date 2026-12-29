import type { RunGit } from './gitLineHistory.js';

export interface GitBranchStatus {
	ahead: number;
	behind: number;
	publishRemotes: string[];
}

export async function readGitBranchStatus(run: RunGit, branch: string): Promise<GitBranchStatus> {
	const empty: GitBranchStatus = { ahead: 0, behind: 0, publishRemotes: [] };
	if (!branch || branch === 'HEAD') {
		return empty;
	}

	try {
		const counts = await run(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
		const match = counts?.trim().match(/^(\d+)\s+(\d+)$/);
		return match ? { ahead: Number(match[1]), behind: Number(match[2]), publishRemotes: [] } : empty;
	} catch {
		// Only offer to publish an existing branch with no configured upstream.
		// A deleted tracking ref or a failed comparison must not retarget a push.
		const ref = `refs/heads/${branch}`;
		const tracking = await run(['for-each-ref', '--format=%(refname)%00%(upstream)', ref]);
		if (tracking?.trimEnd() !== `${ref}\0`) {
			return empty;
		}
		const remotes = await run(['remote']);
		return { ...empty, publishRemotes: remotes?.split(/\r?\n/).filter(Boolean) ?? [] };
	}
}
