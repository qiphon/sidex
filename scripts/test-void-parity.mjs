// Run ported Void/VS Code TDD suites against SideX production modules.
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import Mocha from 'mocha';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mirror = join(root, 'tests', 'void-parity');
const filters = process.argv.slice(2);
const allSuites = globSync('src/**/*.test.ts', { cwd: mirror })
  .map(file => file.replaceAll('\\', '/'))
  .sort();
const catalog = readFileSync(join(mirror, 'upstream-catalog.tsv'), 'utf8')
  .trimEnd().split('\n').slice(1).map(line => line.split('\t'));
const catalogSuites = catalog.filter(([, status]) => status === 'ported' || status === 'partial')
  .map(([file]) => file).sort();
if (JSON.stringify(allSuites) !== JSON.stringify(catalogSuites)) {
  throw new Error('Void parity catalog does not match executable test files');
}
const suites = allSuites
  .filter(file => !filters.length || filters.some(filter => file.includes(filter)))
  .sort();
if (!suites.length) {
  console.error('No matching Void parity test suites');
  process.exit(1);
}

function resolveSource(path) {
  if (existsSync(path)) return path;
  if (path.endsWith('.js')) {
    const ts = path.slice(0, -3) + '.ts';
    if (existsSync(ts)) return ts;
  }
}

// Tests retain their original relative imports. Test helpers live in the
// mirrored directory; everything else resolves to real SideX implementation.
const mirrorImports = {
  name: 'void-parity-mirror',
  setup(builder) {
    builder.onResolve({ filter: /^\./ }, args => {
      const candidate = resolve(args.resolveDir, args.path);
      const rel = relative(mirror, candidate);
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return;
      const found = resolveSource(candidate) ?? resolveSource(resolve(root, rel));
      return found ? { path: found } : undefined;
    });
  },
};

const temporary = mkdtempSync(join(tmpdir(), 'sidex-void-tests-'));
try {
  const output = join(temporary, 'suite.cjs');
  console.log(`Running ${suites.length} Void parity suites against SideX`);
  await build({
    stdin: {
      contents: suites.map(file => `import ${JSON.stringify('./' + file.replaceAll('\\', '/'))};`).join('\n'),
      resolveDir: mirror,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: output,
    sourcemap: 'inline',
    plugins: [mirrorImports],
    tsconfig: join(root, 'tsconfig.json'),
  });
  const mocha = new Mocha({ ui: 'tdd', timeout: 15000, reporter: process.env.SIDEX_TEST_REPORTER || 'dot' });
  mocha.addFile(output);
  await mocha.loadFilesAsync();
  process.exitCode = await new Promise(resolve => mocha.run(failures => resolve(failures ? 1 : 0)));
} finally {
  // Only remove the temporary directory created by this invocation.
  rmSync(temporary, { recursive: true, force: true });
}
// Mocha's callback has completed all tests. Some ported workbench fixtures
// retain event-loop handles under Bun; don't leave the CI process hanging.
process.exit(process.exitCode ?? 0);
