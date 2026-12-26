import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const [branch, sha, timestamp] = process.argv.slice(2);
const pushedAt = Number(timestamp);
if (!branch || !/^[0-9a-f]{40}$/.test(sha) || !Number.isSafeInteger(pushedAt) || pushedAt < 1e12 || pushedAt > Date.now()) {
	throw new Error('Expected branch, full Git SHA and push completion time in Unix milliseconds.');
}

const repo = 'qiphon/sidex';
const due = pushedAt + 600_000;
console.log(`https://github.com/${repo}/commit/${sha} (${branch})`);
console.log(`Pushed ${new Date(pushedAt).toISOString()} · Check once at ${new Date(due).toISOString()}`);
await sleep(Math.max(0, due - Date.now()));

// One snapshot, even when the build is still queued or running.
console.log(`Checked at ${new Date().toISOString()}`);
const { workflow_runs: runs } = JSON.parse(execFileSync('gh', [
	'api', '--hostname', 'github.com', '--method', 'GET', `repos/${repo}/actions/runs`,
	'-f', `head_sha=${sha}`, '-f', `branch=${branch}`, '-f', 'per_page=100',
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024 }));

const matching = runs.filter(run => run.head_sha === sha && run.head_branch === branch &&
	(run.event === 'push' || run.event === 'pull_request'));
if (!matching.some(run => run.path === '.github/workflows/build.yml' || run.name === 'Build Check')) {
	console.log('No matching Build Check run found.');
}
for (const run of matching) {
	console.log(`${run.name} (${run.event}) · ${run.status} · ${run.conclusion ?? 'pending'} · ${run.html_url}`);
}
