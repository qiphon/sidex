import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, closeSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { execFileSync } from 'node:child_process';

export const VSCODE_VERSION = '1.115.0';
const core = ['css', 'html', 'javascript', 'scss', 'theme-defaults', 'typescript-basics'];
const subtree = `vscode-${VSCODE_VERSION}/extensions`;
const urls = [
  `https://github.com/microsoft/vscode/archive/refs/tags/${VSCODE_VERSION}.tar.gz`,
  `https://codeload.github.com/microsoft/vscode/tar.gz/refs/tags/${VSCODE_VERSION}`,
];

function localCandidates() {
  return [
    '/Applications/Visual Studio Code.app/Contents/Resources/app/extensions',
    '/Applications/Cursor.app/Contents/Resources/app/extensions',
    '/usr/share/code/resources/app/extensions',
    '/usr/lib/code/extensions',
    '/opt/visual-studio-code/resources/app/extensions',
    join(homedir(), '.vscode', 'extensions'),
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'resources', 'app', 'extensions')] : []),
    ...(process.env.ProgramFiles ? [join(process.env.ProgramFiles, 'Microsoft VS Code', 'resources', 'app', 'extensions')] : []),
  ];
}

function countCatalog(dir) {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && existsSync(join(dir, entry.name, 'package.json'))).length;
}

function hasFullCatalog(dir) {
  return countCatalog(dir) > 10 && core.every(name => existsSync(join(dir, name, 'package.json')));
}

export function downloadArchive(url, target, run = execFileSync) {
  run(process.platform === 'win32' ? 'curl.exe' : 'curl', [
    '--fail', '--location', '--retry', '2', '--retry-all-errors',
    '--connect-timeout', '20', '--max-time', '120', '--retry-max-time', '180',
    '--output', target, url,
  ], { stdio: 'inherit' });
}

export function extractArchive(stage, run = execFileSync) {
  // GNU tar in Git for Windows treats "C:..." as a remote archive host.
  // Use only a relative archive name and the process working directory.
  const fixture = `${subtree}/terminal-suggest/src/test/fixtures/symlink-test`;
  run('tar', ['-xzf', 'vscode.tar.gz', '--exclude', fixture, '--exclude', `${fixture}/*`, subtree], {
    cwd: stage, stdio: 'inherit',
  });
}

export function copyExtensionCatalog(source, destination, log = console) {
  // Upstream source includes symlink test fixtures. A copied link can point
  // into the deleted extraction directory and break Tauri's asset traversal.
  // Never bundle symlinks in the WebView's static extension resources.
  mkdirSync(destination, { recursive: true });
  cpSync(source, destination, {
    recursive: true, force: true,
    filter(path) {
      if (!lstatSync(path).isSymbolicLink()) return true;
      log.warn(`Skipping non-portable extension symlink: ${path}`);
      return false;
    },
  });
}

function verifyGzip(archive) {
  const fd = openSync(archive, 'r');
  try {
    const header = Buffer.alloc(2);
    if (readSync(fd, header, 0, 2, 0) !== 2 || header[0] !== 0x1f || header[1] !== 0x8b) {
      throw new Error('Downloaded archive is not gzip (possibly an HTTP error response)');
    }
  } finally {
    closeSync(fd);
  }
}

export function setupBuiltinExtensions({
  root = resolve(import.meta.dir, '..'), candidates = localCandidates(),
  download = downloadArchive, attemptsPerSource = 2, log = console,
} = {}) {
  const destination = join(root, 'extensions');
  if (hasFullCatalog(destination)) {
    log.log(`extensions/ already populated (${countCatalog(destination)} extensions) — skipping.`);
    return;
  }
  const publish = source => {
    copyExtensionCatalog(source, destination, log);
    log.log(`Done — ${countCatalog(destination)} extensions installed.`);
  };
  for (const candidate of candidates) {
    if (!hasFullCatalog(candidate)) continue;
    log.log(`Found complete VS Code extension catalog at: ${candidate}`);
    publish(candidate);
    return;
  }

  const temp = mkdtempSync(join(tmpdir(), 'sidex-vscode-catalog-'));
  let lastError;
  try {
    for (const [sourceIndex, url] of urls.entries()) {
      for (let attempt = 1; attempt <= attemptsPerSource; attempt++) {
        const stage = join(temp, `${sourceIndex}-${attempt}`);
        mkdirSync(stage);
        const archive = join(stage, 'vscode.tar.gz');
        const catalog = join(stage, subtree);
        log.log(`Downloading VS Code ${VSCODE_VERSION} catalog from ${url} (attempt ${attempt}/${attemptsPerSource})`);
        try {
          download(url, archive);
          verifyGzip(archive);
          log.log('Extracting and validating extension catalog...');
          extractArchive(stage);
          if (!hasFullCatalog(catalog)) throw new Error('Archive contains an incomplete extension catalog');
        } catch (error) {
          lastError = error;
          log.warn(`Extension catalog attempt failed: ${error.message}`);
          rmSync(stage, { recursive: true, force: true });
          continue;
        }
        publish(catalog);
        return;
      }
    }
    throw new Error(`Unable to download a complete VS Code extension catalog: ${lastError?.message ?? 'no successful attempts'}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    setupBuiltinExtensions();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
