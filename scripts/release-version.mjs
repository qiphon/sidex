import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

export function releaseVersion(base, type, ref, run) {
  if (!/^\d+\.\d+\.\d+$/.test(base)) throw Error('Expected a stable base version');
  if (type === 'tag') {
    if (ref === 'v' + base) return base;
    if (ref.startsWith('v' + base + '-') && /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*$/.test(ref.slice(base.length + 2))) return ref.slice(1);
    throw Error('Release tag must match v' + base);
  }
  if (!/^[1-9]\d*$/.test(run)) throw Error('Invalid workflow run number');
  const branchVersion = type === 'branch' ? /^release-(\d+\.\d+\.\d+)$/.exec(ref)?.[1] : undefined;
  return (branchVersion ?? base) + '-preview.' + run;
}

if (import.meta.main) {
  const env = process.env;
  const base = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')).version;
  const version = releaseVersion(base, env.GITHUB_REF_TYPE, env.GITHUB_REF_NAME, env.GITHUB_RUN_NUMBER);
  for (const path of ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/tauri.sidex-ui.conf.json',
    'src-tauri/Cargo.toml', 'Cargo.lock', 'src-tauri/Cargo.lock']) {
    const pattern = path.endsWith('.json') ? /("version": ")([^"]+)/ :
      path.endsWith('.lock') ? /(name = "sidex"\r?\nversion = ")([^"]+)/ : /^(version = ")([^"]+)/m;
    const input = readFileSync(path, 'utf8');
    if (input.match(pattern)?.[2] !== base) throw Error('Version mismatch: ' + path);
    let stamped = input.replace(pattern, (_, prefix) => prefix + version);
    // Only the desktop executable is shipped here. Avoid linking extra mobile
    // libraries for each desktop target while preserving the source manifest.
    if (path === 'src-tauri/Cargo.toml') {
      stamped = stamped.replace(/^crate-type = \["staticlib", "cdylib", "rlib"\]/m, 'crate-type = ["rlib"]');
    }
    writeFileSync(path, stamped);
  }
  // WiX cannot derive its four numeric fields from a preview.N suffix.
  if (version.includes('-')) {
    const path = 'src-tauri/tauri.release.conf.json';
    const config = JSON.parse(readFileSync(path, 'utf8'));
    config.bundle.windows ??= {};
    config.bundle.windows.wix ??= {};
    config.bundle.windows.wix.version = version.split('-')[0] + '.' + (Number(env.GITHUB_RUN_NUMBER) % 65536);
    writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
  }
  appendFileSync(env.GITHUB_OUTPUT, `tag=v${version}\npreview=${version.includes('-')}\n`);
}
