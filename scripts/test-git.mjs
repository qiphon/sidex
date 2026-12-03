import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transform } from 'esbuild';
import Mocha from 'mocha';

// The original Git suite mixes ES imports with a CommonJS export. Compile it
// without changing its assertions, then execute the result inside Bun.
const temp = mkdtempSync(join(tmpdir(), 'sidex-git-tests-'));
try {
  const source = 'src/vs/workbench/contrib/scm/browser/git.contribution.test.ts';
  const output = join(temp, 'git.test.cjs');
  const { code } = await transform(readFileSync(source, 'utf8'), {loader:'ts', format:'cjs', sourcemap:'inline', sourcefile:source});
  writeFileSync(output, code);
  const mocha = new Mocha();
  mocha.addFile(output);
  await mocha.loadFilesAsync();
  process.exitCode = await new Promise(resolve => mocha.run(failures => resolve(failures ? 1 : 0)));
} finally {
  rmSync(temp, {recursive:true, force:true});
}
