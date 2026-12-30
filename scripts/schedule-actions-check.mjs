// One detached cloud-workspace timer per final push. No GitHub workflow changes.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const repo = 'qiphon/sidex';
const delay = 600_000;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const head = branch => git('ls-remote', '--heads', 'origin', 'refs/heads/' + branch).split(/\s/)[0];
const api = path => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));

export async function checkLater({ branch, sha, pushedAt }, io) {
  await io.sleep(Math.max(0, pushedAt + delay - io.now()));
  if (!io.current() || io.head(branch) !== sha) return 'Cancelled or superseded. No Actions query.';
  const root = `repos/${repo}/actions/runs`;
  const data = io.api(`${root}?event=push&branch=${encodeURIComponent(branch)}&head_sha=${sha}&per_page=100`);
  const runs = data.workflow_runs.filter(run => run.event === 'push' && run.head_sha === sha && run.head_branch === branch);
  const lines = [];
  if (!runs.some(run => run.name === 'Release')) lines.push('Release not dispatched at check time.');
  for (const run of runs) {
    lines.push(`${run.name}  ${run.conclusion ?? run.status}  ${run.html_url}`);
    const { jobs } = io.api(`${root}/${run.id}/jobs?per_page=100`);
    for (const job of jobs) {
      const steps = (job.steps ?? []).filter(s => s.conclusion === 'failure' || s.status === 'in_progress');
      lines.push([job.name, job.conclusion ?? job.status, ...steps.map(s => s.name)].join('  '));
    }
  }
  return lines.join('\n');
}

if (import.meta.main) {
  const pushedAt = Date.now();
  const dir = join(git('rev-parse', '--path-format=absolute', '--git-common-dir'), 'sidex-actions');
  const latest = join(dir, 'latest');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const action = process.argv[2];
  if (action === '--worker') {
    const task = JSON.parse(process.argv[3]);
    const log = join(dir, task.sha + '.log');
    try {
      const result = await checkLater(task, {
        now: Date.now, sleep: Bun.sleep, head, api,
        current: () => readFileSync(latest, 'utf8') === task.sha,
      });
      appendFileSync(log, result + '\n');
    } catch (error) {
      appendFileSync(log, `Check unavailable: ${error.message.split('\n')[0]}\n`);
      process.exitCode = 1;
    }
  } else if (action === '--cancel') {
    writeFileSync(latest, '');
  } else if (action === '--show') {
    const sha = Bun.file(latest).size ? readFileSync(latest, 'utf8') : '';
    console.log(sha ? readFileSync(join(dir, sha + '.log'), 'utf8') : 'No scheduled check.');
  } else {
    if (action) throw Error('Expected no arguments, --show or --cancel');
    const sha = git('rev-parse', 'HEAD');
    const branch = git('branch', '--show-current');
    if (!branch || head(branch) !== sha) throw Error('Remote branch does not match the local commit');
    const log = join(dir, sha + '.log');
    const info = `${repo} ${branch} ${sha} Release\nPushed ${new Date(pushedAt).toISOString()} · check at ${new Date(pushedAt + delay).toISOString()}\n`;
    // Exclusive creation prevents scheduling the same commit twice.
    writeFileSync(log, info, { flag: 'wx', mode: 0o600 });
    writeFileSync(latest, sha);
    const task = JSON.stringify({ branch, sha, pushedAt });
    const child = spawn(process.execPath, [import.meta.path, '--worker', task], { detached: true, stdio: 'ignore' });
    child.unref();
    console.log(info + `Background task ${child.pid} · ${log}`);
  }
}
