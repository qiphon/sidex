import { spawnSync } from 'node:child_process';

// Run both groups even if one fails; the TDD red baseline must include every test.
const suites = [
  ['cargo', ['build', '-p', 'sidex-settings', '--example', 'backup_v2_driver', '--locked']],
  // Debug Rust encryption/restore can legitimately exceed Bun's 5s default.
  [process.execPath, ['test', '--timeout', '120000', 'tests/backup-v2/ui.test.mjs', 'tests/backup-v2/restore-transaction.test.mjs']],
  ['cargo', ['test', '-p', 'sidex-settings', '--test', 'backup_v2_contract', '--locked']],
];
let failed = false;
for (const [command, args] of suites) {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error) console.error(result.error.message);
  failed ||= result.status !== 0;
}
process.exitCode = failed ? 1 : 0;
