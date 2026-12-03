import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

// Go release archives and SHA-256 values from https://go.dev/dl/.
// Keep the downloadable SDK pinned to a patched release in go.mod's series.
const GO_VERSION = '1.26.11';
const CHECKSUMS = {
  'darwin-amd64': '394baae971332f2bc783d6e2004ae57101479bd3b06ed8209a3fe3570d4ce498',
  'darwin-arm64': 'e3a42e67a7a8acf450ebada2b074c7ca863000ca514907b7185b45e8f5cdff57',
  'linux-amd64': '9849f4e04ee35303714e34fbc3ac8ab44ea3e448a95aa182f91e3b9b79c710ec',
  'linux-arm64': '6c2f29b458b5add0835f18b776f69c8881a6d88428f1484a6da55755e620757e',
  'windows-amd64': '71ae086f0137e665f855a811cc119152b6a783e0bbc1b906e709f46d80141eb0',
  'windows-arm64': 'a4c7e96d431ad186392a25e00db525839c6ee3840e80385e3c187e41e4f1f8d2',
};

export function getGoArchive(platform, arch) {
  const goos = {darwin:'darwin',linux:'linux',win32:'windows'}[platform];
  const goarch = {x64:'amd64',arm64:'arm64'}[arch];
  const sha256 = CHECKSUMS[`${goos}-${goarch}`];
  if (!sha256) throw new Error(`Unsupported Go SDK host: ${platform}-${arch}`);
  const filename = `go${GO_VERSION}.${goos}-${goarch}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;
  return { filename, sha256 };
}

export function verifyGoArchive(file, expected) {
  const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (hash !== expected) throw new Error('Go SDK archive checksum mismatch');
}

function probeGo(binary) {
  const env = {...process.env,GOTOOLCHAIN:'local'};
  delete env.GOROOT;
  try { return execFileSync(binary,['version'],{env,encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:10000}).trim(); }
  catch { return null; }
}

function compatibleVersion(output) {
  const match = /^go version go(\d+)\.(\d+)(?:\.\d+)?\s/.exec(output || '');
  return !!match && (Number(match[1]) > 1 || Number(match[1]) === 1 && Number(match[2]) >= 26);
}

function installGo(archive, platform) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sidex-go-sdk-'));
  const dispose = () => fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  try {
    const file = path.join(dir,archive.filename);
    console.log(`Downloading Go SDK ${archive.filename}`);
    const curl = platform === 'win32' ? 'curl.exe' : 'curl';
    execFileSync(curl,['--fail','--location','--retry','3','--connect-timeout','15','--max-time','300','--output',file,`https://go.dev/dl/${archive.filename}`],{stdio:'inherit'});
    verifyGoArchive(file,archive.sha256);
    execFileSync('tar',['-xf',file,'-C',dir],{stdio:'inherit'});
    const binary = path.join(dir,'go','bin',platform === 'win32' ? 'go.exe' : 'go');
    if (!compatibleVersion(probeGo(binary))) throw new Error('Downloaded Go SDK is not executable or is below Go 1.26');
    console.log(`Go SDK ready: ${GO_VERSION}`);
    return {binary,dispose};
  } catch (error) {
    dispose();
    throw new Error(`Could not prepare Go SDK ${archive.filename}: ${error.message}`,{cause:error});
  }
}

export function resolveGoToolchain({platform=process.platform,arch=process.arch,explicitBinary=process.env.SIDEX_GO_BINARY,probe=probeGo,install=installGo}={}) {
  const candidate = explicitBinary || 'go';
  const version = probe(candidate);
  if (compatibleVersion(version)) {
    console.log(`Using ${version}`);
    return {binary:candidate,dispose(){}};
  }
  if (explicitBinary) throw new Error('SIDEX_GO_BINARY does not point to an executable Go 1.26+ SDK');
  console.log('Go 1.26+ is missing or unavailable; preparing a verified host SDK');
  return install(getGoArchive(platform,arch),platform);
}
