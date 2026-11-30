// Run every newly added suite even when an earlier suite is red or cannot
// compile. An absent production interface is a test-first failure, not green.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cargo = process.env.CARGO || 'cargo';
const rust = ['--test-threads=1', '--nocapture'];
const suites = [
  ['P0.2 / P0.4 / P0.5 frontend contracts', process.execPath, ['--test', '--test-concurrency=1', 'tests/p0/frontend.test.mjs']],
  ['P0.1 Oxc', cargo, ['test', '--locked', '--manifest-path', 'extensions-rust/Cargo.toml', '-p', 'typescript-language-extension', '--test', 'p0_oxc', 'p0_oxc_', '--', ...rust]],
  ['P0.2 native document sync', cargo, ['test', '--locked', '-p', 'sidex-lsp', '--test', 'p0_document_sync', '--', ...rust]],
  ['P0.2 TSRS wire', cargo, ['test', '--locked', '-p', 'sidex-lsp', '--test', 'p0_tsrs_wire', '--', ...rust]],
  ['P0.3 native WASM scheduler', cargo, ['test', '--locked', '-p', 'sidex-extensions', '--test', 'p0_wasm_scheduler', '--', ...rust]],
  ['P0.4 native file I/O', cargo, ['test', '--locked', '-p', 'sidex-workspace', '--test', 'p0_file_io', '--', ...rust]],
  ['P0.5 native incremental index', cargo, ['test', '--locked', '-p', 'sidex-context', '--test', 'p0_incremental_index', '--', ...rust]],
];

const summary = [];
for (const [name, executable, args] of suites) {
  console.log(`\n--- ${name} ---`);
  const result = spawnSync(executable, args, { cwd: root, stdio: 'inherit', env: process.env });
  const status = result.status ?? 1;
  summary.push({ name, status });
  if (result.error) console.error(result.error.message);
}

console.log('\nP0 suite exit codes (0 = green; nonzero = failed or blocked):');
for (const { name, status } of summary) console.log(`${status === 0 ? 'GREEN' : 'RED  '}  ${name}: ${status}`);
process.exitCode = summary.some(({ status }) => status !== 0) ? 1 : 0;
