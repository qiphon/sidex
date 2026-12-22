import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolveGoToolchain } from './go-toolchain.js';

// SQLite and Tree-sitter require CGO. macOS clang supports both targets;
// Windows ARM64 packages use the x64 sidecar on Windows' x64 emulation.
export function stageAiServer({root = process.cwd(), platform = process.platform, arch = process.arch, goBinary = 'go', cacheDir,
  build = (args, options) => execFileSync(goBinary, args, {...options, stdio: 'inherit'})} = {}) {
  const goos = {darwin:'darwin',win32:'windows',linux:'linux'}[platform];
  if (!goos || !['x64','arm64'].includes(arch)) throw new Error(`Unsupported AI server platform: ${platform}-${arch}`);
  const arches = platform === 'darwin' ? ['amd64','arm64'] : [arch === 'x64' ? 'amd64' : 'arm64'];
  for (const goarch of arches) {
    const dest = path.join(root,'src-tauri','ai-server',`${platform}-${goarch === 'amd64' ? 'x64' : goarch}`);
    fs.mkdirSync(dest,{recursive:true});
    const binary = path.join(dest,`sidex-server${platform === 'win32' ? '.exe' : ''}`);
    const pending = `${binary}.building`;
    if (fs.existsSync(pending)) fs.unlinkSync(pending);
    const env = {...process.env, GOOS:goos, GOARCH:goarch, CGO_ENABLED:'1', GOTOOLCHAIN:'local'};
    delete env.GOROOT;
    if (platform === 'darwin') {
      env.CC = 'clang';
      env.CXX = 'clang++';
      const clangArch = goarch === 'amd64' ? 'x86_64' : 'arm64';
      env.CGO_CFLAGS = `${env.CGO_CFLAGS || ''} -arch ${clangArch}`.trim();
      env.CGO_LDFLAGS = `${env.CGO_LDFLAGS || ''} -arch ${clangArch}`.trim();
    }
    try {
      // Give Go the previous link output. Go checks the build ID against the
      // current sources, flags and toolchain even on a partial Actions cache hit.
      const cached = cacheDir && path.join(cacheDir, 'sidex-bin', platform + '-' + goarch, path.basename(binary));
      if (cached && fs.existsSync(cached)) fs.copyFileSync(cached, pending);
      const args = ['build', '-tags', 'fts5', '-trimpath'];
      // An unrelated frontend commit should not change the sidecar's build ID.
      if (cached) args.push('-buildvcs=false');
      build([...args, '-o', pending, './cmd/server'], {cwd:path.join(root,'sidexai','sidex-server'), env});
      if (!fs.existsSync(pending) || !fs.statSync(pending).isFile() || !fs.statSync(pending).size) throw new Error(`AI server binary not produced: ${platform}-${goarch}`);
      if (platform !== 'win32') fs.chmodSync(pending,0o755);
      fs.renameSync(pending,binary);
      if (cached) {
        fs.mkdirSync(path.dirname(cached), {recursive:true});
        fs.copyFileSync(binary, cached);
      }
      console.log(`AI server staged: ${platform}-${goarch}`);
    } finally {
      if (fs.existsSync(pending)) fs.unlinkSync(pending);
    }
  }
}

export async function waitForAiHealth(url, {attempts = 40, delay = 500, request = fetch} = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await request(`${url}/v1/health`, {signal: AbortSignal.timeout(1000)});
      if (response.ok && (await response.json()).status === 'ok') return;
    } catch { /* service may still be opening its database */ }
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  throw new Error('AI server failed its health check');
}

async function smokeNativeServer(root = process.cwd()) {
  const binary = path.join(root,'src-tauri','ai-server',`${process.platform}-${process.arch}`,`sidex-server${process.platform === 'win32' ? '.exe' : ''}`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'sidex-ai-smoke-'));
  const listener = net.createServer();
  const port = await new Promise((resolve,reject) => {
    listener.once('error',reject);
    listener.listen(0,'127.0.0.1',()=>resolve(listener.address().port));
  });
  await new Promise(resolve => listener.close(resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR)$/i.test(key)));
  Object.assign(env,{HOME:home,USERPROFILE:home,SIDEX_HOME:home,SIDEX_DATA_DIR:path.join(home,'data'),SIDEX_PORT:String(port),SIDEX_BIND_ADDR:'127.0.0.1',SIDEX_NO_AUTH:'1'});
  const child = spawn(binary,[],{env,stdio:'ignore',windowsHide:true});
  const stopped = new Promise(resolve => {
    child.once('error',resolve);
    child.once('exit',resolve);
  });
  try {
    await Promise.race([waitForAiHealth(`http://127.0.0.1:${port}`),stopped.then(()=>{throw new Error('AI server exited before health check');})]);
    console.log('Native AI server health check passed');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await stopped;
    fs.rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sdk = resolveGoToolchain();
  try {
    const cacheDir = process.env.GITHUB_ACTIONS === 'true' ? process.env.GOCACHE : undefined;
    stageAiServer({goBinary:sdk.binary, cacheDir});
    await smokeNativeServer();
  } finally { sdk.dispose(); }
}
