import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Pin runtime versions independently of the build machine's Bun version.
const TSRS_VERSION = '7.1.0-beta.tsrs5';
const BUN_VERSION = '1.5.0';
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

// Use Bun's registry/integrity handling, without executing package scripts.
// Explicit platform/CPU overrides allow staging cross-architecture packages.
function unpackRuntimePackage(spec, destination) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-native-package-'));
  try {
    const split = spec.lastIndexOf('@');
    const name = spec.slice(0, split), version = spec.slice(split + 1);
    fs.writeFileSync(path.join(temp, 'package.json'), JSON.stringify({private:true, dependencies:{[name]:version}}));
    execFileSync(process.execPath, ['install', '--ignore-scripts', '--os=*', '--cpu=*'], {cwd:temp, stdio:'inherit'});
    fs.cpSync(path.join(temp, 'node_modules', name), destination, {recursive:true, dereference:true});
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// The CLI loads a sibling N-API binding before looking for node_modules. Cross
// builds need the binding for the installed application, not the build host.
async function stageOxcTool(tool, { root = process.cwd(), platform = process.platform, unpack = unpackRuntimePackage } = {}) {
  const suffix = { darwin: '', linux: '-gnu', win32: '-msvc' }[platform];
  if (suffix === undefined) throw new Error(`Unsupported ${tool} platform: ${platform}`);
  const modules = path.join(root, 'node_modules');
  const cli = path.join(modules, tool);
  requireFile(path.join(cli, 'dist/cli.js'), `${tool} CLI`);
  const { version } = JSON.parse(fs.readFileSync(path.join(cli, 'package.json'), 'utf8'));
  for (const arch of ['x64', 'arm64']) {
    const target = `${platform}-${arch}${suffix}`;
    const name = `@${tool}/binding-${target}`;
    const binary = `${tool}.${target}.node`;
    const out = path.join(root, 'src-tauri/extension-host/runtime', `${platform}-${arch}`, tool);
    const marker = path.join(out, 'package.json');
    const binding = path.join(out, 'dist', binary);
    const pool = path.join(out, 'node_modules/tinypool');
    if (fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')).version === version
      && (tool !== 'oxfmt' || fs.existsSync(path.join(pool, 'dist/index.js')) && fs.existsSync(path.join(out, 'dist/cli-worker.js')))
      && fs.existsSync(binding) && fs.statSync(binding).size && fs.existsSync(path.join(out, 'dist/cli.js'))) continue;
    fs.rmSync(out, { recursive: true, force: true });
    fs.cpSync(path.join(cli, 'dist'), path.join(out, 'dist'), { recursive: true, dereference: true });
    fs.copyFileSync(path.join(cli, 'LICENSE'), path.join(out, 'LICENSE'));
    // Oxfmt imports tinypool even for stdin. No project dependencies or network at runtime.
    if (tool === 'oxfmt') {
      const source = path.join(modules, 'tinypool');
      requireFile(path.join(source, 'dist/index.js'), 'Oxfmt worker pool');
      requireFile(path.join(out, 'dist/cli-worker.js'), 'Oxfmt CLI worker');
      fs.cpSync(source, pool, { recursive: true, dereference: true });
    }
    const installed = path.join(modules, name);
    const manifest = path.join(installed, 'package.json');
    if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, 'utf8')).version === version) {
      fs.copyFileSync(path.join(installed, binary), binding);
    } else {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), `sidex-${tool}-`));
      try {
        await unpack(`${name}@${version}`, temp);
        fs.copyFileSync(path.join(temp, binary), binding);
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }
    requireFile(binding, `${tool} native binding`);
    fs.copyFileSync(path.join(cli, 'package.json'), marker);
  }
}

export const stageOxlintResources = options => stageOxcTool('oxlint', options);
export const stageOxfmtResources = options => stageOxcTool('oxfmt', options);

export async function stageDesktopLanguageResources({ root = process.cwd(), platform = process.platform, unpack = unpackRuntimePackage } = {}) {
  if (!['darwin', 'win32', 'linux'].includes(platform)) throw new Error(`Unsupported desktop platform: ${platform}`);
  const host = path.join(root, 'src-tauri', 'extension-host');
  stageComponents(root, host);
  requireFile(path.join(host, 'typescript/lib/tsserver.js'), 'bundled tsserver.js');
  await stageOxlintResources({ root, platform, unpack });
  await stageOxfmtResources({ root, platform, unpack });
  // A reused checkout can contain runtime folders for multiple targets.
  // The Tauri resource glob includes all of them, not just the build host.
  for (const os of ['darwin','win32','linux']) {
    for (const cpu of ['x64','arm64']) {
      fs.rmSync(path.join(host, 'runtime', `${os}-${cpu}`, 'node'), {recursive:true, force:true});
    }
  }
  const tsrsExecutable = platform === 'win32' ? 'tsrs.exe' : 'tsrs';
  // Tauri can cross-compile on Windows/macOS. Include both architectures so
  // the installed app selects the right executable, not the CI host's arch.
  for (const arch of ['x64', 'arm64']) {
    const target = path.join(host, 'runtime', `${platform}-${arch}`);
    // The macOS packager selects runtime folders per architecture. Include
    // the same pure JS codecs as the workbench in each selected folder.
    const iconv = require.resolve('@vscode/iconv-lite-umd');
    const codecs = path.join(target, 'iconv');
    fs.mkdirSync(codecs, { recursive: true });
    fs.copyFileSync(iconv, path.join(codecs, 'iconv-lite-umd.cjs'));
    fs.copyFileSync(iconv + '.LICENSE.txt', path.join(codecs, 'iconv-lite-umd.js.LICENSE.txt'));
    fs.copyFileSync(path.resolve(path.dirname(iconv), '../LICENSE'), path.join(codecs, 'LICENSE'));
    const tsrsPackage = `@tsrs/${platform}-${arch}${platform === 'linux' ? '-gnu' : ''}`;
    const tsrsBinary = path.join(target, 'tsrs', tsrsExecutable);
    const marker = path.join(target, 'versions.json');
    const versions = JSON.stringify({ tsrs: TSRS_VERSION });
    if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === versions
      && fs.existsSync(tsrsBinary) && fs.existsSync(path.join(target, 'tsrs/lib.d.ts'))) continue;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-native-runtime-'));
    try {
      await unpack(`${tsrsPackage}@${TSRS_VERSION}`, path.join(temp, 'tsrs'));
      requireFile(path.join(temp, 'tsrs', tsrsExecutable), 'TSRS executable');
      requireFile(path.join(temp, 'tsrs/lib.d.ts'), 'TSRS standard library');
      fs.mkdirSync(target, { recursive: true });
      fs.cpSync(path.join(temp, 'tsrs'), path.join(target, 'tsrs'), { recursive: true, force: true });
      if (platform !== 'win32') {
        fs.chmodSync(tsrsBinary, 0o755);
      }
      fs.writeFileSync(marker, versions);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  console.log(`Desktop language resources staged (${platform}, TSRS ${TSRS_VERSION})`);
}

// Desktop installers ship Bun as their only JavaScript engine.
export async function stageBunRuntimeResources({ root = process.cwd(), platform = process.platform, unpack = unpackRuntimePackage } = {}) {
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
  execFileSync(process.execPath, ['test', ...tests], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, SIDEX_TEST_BUN_BINARY: binary, SIDEX_REQUIRE_BUN_TESTS: '1' },
  });
}

// The ordinary Tauri build invokes this path. Do not silently ship a
// Node-only installer when Bun staging or its compatibility suite fails.
export async function stageDesktopRuntimeResources({
  root = process.cwd(), platform = process.platform, arch = process.arch,
  unpack = unpackRuntimePackage, verify = verifyPackagedBun,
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
