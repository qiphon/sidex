import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { annotate } from '../tests/vscode-api/limitations.mjs';
import { catalog, reference, sdk, report, writeReport } from '../tests/vscode-api/inventory.mjs';

const { values } = parseArgs({ options: { out: { type: 'string', default: 'target/vscode-api' } } });
const dir = resolve(values.out);
const work = mkdtempSync(join(tmpdir(), 'sidex-api-report-'));
const evidence = join(work, 'evidence.jsonl');
const checks = join(work, 'runtime.json');
const run = (files, env) => {
  const proc = Bun.spawnSync([process.execPath, 'test', '--only-failures', '--timeout', '60000',
    '--max-concurrency', '1', ...files], { stdout: 'inherit', stderr: 'inherit', env: { ...process.env, ...env } });
  if (proc.exitCode !== 0) throw Error('API tests failed. The previous report has not been updated.');
};

try {
  const suites = [];
  for (const path of new Bun.Glob('tests/release/*.test.mjs').scanSync('.')) {
    if ((await Bun.file(path).text()).includes('../vscode-api/case.mjs')) suites.push(path);
  }
  if (!suites.length) throw Error('No extension behavior tests found');
  run(['tests/release/vscode-api-inventory.test.mjs', ...suites.sort()], { SIDEX_API_RESULTS: evidence });
  // The extension host installs a process-wide module shim. Keep it out of
  // the catalog and assertion process, as in the release gate.
  run(['tests/vscode-api/generated.test.mjs'], { SIDEX_API_CHECKS: checks });
  const cases = catalog(await Bun.file(reference).text());
  const local = catalog(await Bun.file(sdk).text());
  const observations = new Map(await Bun.file(checks).json());
  const recorded = (await Bun.file(evidence).text()).split('\n').filter(Boolean).map(line => JSON.parse(line));
  if (!recorded.length || observations.size !== cases.length) throw Error('Incomplete API observations');
  const data = report(cases, local, observations, recorded);
  annotate(data);
  await writeReport(dir, data);
  console.log(JSON.stringify(data.summary, null, 2));
  console.log('API test report', join(dir, 'index.html'));
  if (data.summary.partial) throw Error('Missing regression evidence for ' + data.summary.partial + ' previous gaps');
} finally {
  rmSync(work, { recursive: true, force: true });
}
