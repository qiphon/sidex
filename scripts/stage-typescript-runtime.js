import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Pin the runtime versions independently of the build machine's Node version.
const NODE_VERSION = '24.22.3';
const TSRS_VERSION = '7.1.0-beta.tsrs5';
const BUN_VERSION = '1.4.5';
const EXTENSIONS = ['typescript', 'rust', 'go', 'python', 'cpp'];

function requireFile(file, description) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile() || !fs.statSync(file).size) {
    throw new Error(`Missing ${description}: ${file}`);
  }
}

function stageComponents(root, host) {
  for (const language of EXTENSIONS) {
    const name = `${language}-language-extension`;
    const source = path.join(root, 'extensions-rust', name, 'sidex.toml');
    if (!fs.existsSync(source) && language !== 'typescript') continue;
    requireFile(source, 'TypeScript WASM manifest');
    const manifest = fs.readFileSync(source, 'utf8');
    const entry = manifest.match(/^wasm\s*=\s*"([^"]+)"\s*$/m);
    if (!entry) throw new Error(`No wasm entry in ${source}`);
    const binary = path.resolve(path.dirname(source), entry[1]);
    if (!fs.existsSync(binary) && language !== 'typescript') continue;
    requireFile(binary, 'TypeScript WASM component (build extensions-rust for wasm32-wasip2 in release mode)');
    const fd = fs.openSync(binary, 'r');
    try {
      const magic = Buffer.alloc(8);
      fs.readSync(fd, magic, 0, 8, 0);
      if (!magic.equals(Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]))) {
        throw new Error(`Not a WASM component: ${binary}`);
      }
    } finally {
      fs.closeSync(fd);
    }
    const destination = path.join(host, 'wasm-extensions', name);
    fs.mkdirSync(destination, { recursive: true });
    fs.copyFileSync(binary, path.join(destination, path.basename(binary)));
    fs.writeFileSync(path.join(destination, 'sidex.toml'),
      manifest.replace(entry[0], `wasm = "./${path.basename(binary)}"`));
  }
}

// Use npm's registry/integrity handling, without executing package scripts.
// npm_execpath is supplied by the npm build:desktop script, including Windows.
function unpackNpmPackage(spec, destination) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-native-package-'));
  try {
    const args = ['pack', spec, '--ignore-scripts', '--json', '--pack-destination', temp];
    const output = process.env.npm_execpath
      ? execFileSync(process.execPath, [process.env.npm_execpath, ...args], { encoding: 'utf8' })
      : execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { encoding: 'utf8', shell: process.platform === 'win32' });
    const [{ filename }] = JSON.parse(output);
    fs.mkdirSync(destination, { recursive: true });
    execFileSync('tar', ['-xf', path.join(temp, filename), '-C', destination, '--strip-components=1']);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export async function stageDesktopLanguageResources({ root = process.cwd(), platform = process.platform, unpack = unpackNpmPackage } = {}) {
  if (!['darwin', 'win32', 'linux'].includes(platform)) throw new Error(`Unsupported desktop platform: ${platform}`);
  const host = path.join(root, 'src-tauri', 'extension-host');
  stageComponents(root, host);
  requireFile(path.join(host, 'typescript/lib/tsserver.js'), 'bundled tsserver.js');
  const executable = platform === 'win32' ? 'node.exe' : 'node';
  const tsrsExecutable = platform === 'win32' ? 'tsrs.exe' : 'tsrs';
  // Tauri can cross-compile on Windows/macOS. Include both architectures so
  // the installed app selects the right executable, not the CI host's arch.
  for (const arch of ['x64', 'arm64']) {
    const target = path.join(host, 'runtime', `${platform}-${arch}`);
    const nodePackage = platform === 'win32' ? `node-win-${arch}`
      : platform === 'darwin' && arch === 'arm64' ? 'node-bin-darwin-arm64'
      : `node-${platform}-${arch}`;
    const tsrsPackage = `@tsrs/${platform}-${arch}${platform === 'linux' ? '-gnu' : ''}`;
    const nodeBinary = path.join(target, 'node', 'bin', executable);
    const tsrsBinary = path.join(target, 'tsrs', tsrsExecutable);
    const marker = path.join(target, 'versions.json');
    const versions = JSON.stringify({ node: NODE_VERSION, tsrs: TSRS_VERSION });
    if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === versions
      && fs.existsSync(nodeBinary) && fs.existsSync(tsrsBinary) && fs.existsSync(path.join(target, 'tsrs/lib.d.ts'))) continue;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-native-runtime-'));
    try {
      await unpack(`${nodePackage}@${NODE_VERSION}`, path.join(temp, 'node'));
      await unpack(`${tsrsPackage}@${TSRS_VERSION}`, path.join(temp, 'tsrs'));
      const sourceNode = path.join(temp, 'node', 'bin', executable);
      requireFile(sourceNode, 'Node executable');
      requireFile(path.join(temp, 'tsrs', tsrsExecutable), 'TSRS executable');
      requireFile(path.join(temp, 'tsrs/lib.d.ts'), 'TSRS standard library');
      fs.mkdirSync(path.dirname(nodeBinary), { recursive: true });
      fs.copyFileSync(sourceNode, nodeBinary);
      for (const file of ['LICENSE', 'LICENSE.txt']) {
        const license = path.join(temp, 'node', file);
        if (fs.existsSync(license)) fs.copyFileSync(license, path.join(target, 'node', file));
      }
      fs.cpSync(path.join(temp, 'tsrs'), path.join(target, 'tsrs'), { recursive: true, force: true });
      if (platform !== 'win32') {
        fs.chmodSync(nodeBinary, 0o755);
        fs.chmodSync(tsrsBinary, 0o755);
      }
      fs.writeFileSync(marker, versions);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  console.log(`Desktop language resources staged (${platform}, Node ${NODE_VERSION}, TSRS ${TSRS_VERSION})`);
}

// Desktop installers carry Bun alongside Node to provide an offline default
// runtime and a compatibility fallback.
export async function stageBunRuntimeResources({ root = process.cwd(), platform = process.platform, unpack = unpackNpmPackage } = {}) {
  if (!['darwin', 'win32', 'linux'].includes(platform)) throw new Error(`Unsupported desktop platform: ${platform}`);
  const host = path.join(root, 'src-tauri', 'extension-host');
  const executable = platform === 'win32' ? 'bun.exe' : 'bun';
  const packagePlatform = platform === 'win32' ? 'windows' : platform;
  for (const arch of ['x64','arm64']) {
    const target = path.join(host, 'runtime', `${platform}-${arch}`, 'bun');
    const binary = path.join(target, 'bin', executable);
    const marker = path.join(target, 'version.txt');
    if (fs.existsSync(marker) && fs.readFileSync(marker,'utf8') === BUN_VERSION
      && fs.existsSync(binary) && fs.statSync(binary).isFile() && fs.statSync(binary).size > 0) continue;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-bun-package-'));
    try {
      await unpack(`@oven/bun-${packagePlatform}-${arch === 'arm64' ? 'aarch64' : 'x64'}@${BUN_VERSION}`, temp);
      const source = path.join(temp, 'bin', executable);
      requireFile(source, 'Bun executable');
      fs.mkdirSync(path.dirname(binary), { recursive: true });
      fs.copyFileSync(source, binary);
      for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt']) {
        if (fs.existsSync(path.join(temp,name))) fs.copyFileSync(path.join(temp,name),path.join(target,name));
      }
      if (platform !== 'win32') fs.chmodSync(binary, 0o755);
      fs.writeFileSync(marker, BUN_VERSION);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  console.log(`Desktop Bun runtime staged (${platform}, Bun ${BUN_VERSION})`);
}

function verifyPackagedBun(binary, root) {
  const tests = fs.readdirSync(path.join(root, 'tests/bun-migration')).filter(name => name.endsWith('.test.mjs'))
    .map(name => path.join(root, 'tests/bun-migration', name));
  execFileSync(process.execPath, ['--test', ...tests], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, SIDEX_TEST_BUN_BINARY: binary, SIDEX_REQUIRE_BUN_TESTS: '1' },
  });
}

// The ordinary Tauri build invokes this path. Do not silently ship a
// Node-only installer when Bun staging or its compatibility suite fails.
export async function stageDesktopRuntimeResources({
  root = process.cwd(), platform = process.platform, arch = process.arch,
  unpack = unpackNpmPackage, verify = verifyPackagedBun,
} = {}) {
  if (!['x64','arm64'].includes(arch)) throw new Error(`Unsupported desktop architecture: ${arch}`);
  await stageDesktopLanguageResources({ root, platform, unpack });
  await stageBunRuntimeResources({ root, platform, unpack });
  const executable = platform === 'win32' ? 'bun.exe' : 'bun';
  const binary = path.resolve(root, 'src-tauri', 'extension-host', 'runtime', `${platform}-${arch}`, 'bun/bin', executable);
  requireFile(binary, 'Bun executable for build host');
  await verify(binary, root);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await stageDesktopRuntimeResources();
}
