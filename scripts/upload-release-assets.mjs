import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

async function describeAsset(directory, name) {
  const path = join(directory, name);
  const stat = statSync(path);
  if (!stat.isFile() || !stat.size) throw new Error('Invalid release asset: ' + path);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { name, path, size: stat.size, digest: 'sha256:' + hash.digest('hex') };
}

export async function uploadReleaseAssets(tag, {
  directory = 'dist-artifacts',
  gh = args => execFileSync('gh', args, { encoding: 'utf8' }),
  sleep = Bun.sleep,
} = {}) {
  if (!tag) throw new Error('Missing release tag');
  const files = [];
  for (const name of readdirSync(directory)) files.push(await describeAsset(directory, name));
  if (!files.length) throw new Error('No release assets found in ' + directory);

  // A gateway error can arrive after GitHub saved an asset, or leave a
  // zero-byte "starter". Reconcile this platform's files before retrying.
  function pending() {
    const { assets } = JSON.parse(gh(['api', 'repos/{owner}/{repo}/releases/tags/' + encodeURIComponent(tag)]));
    const remote = new Map(assets.map(asset => [asset.name, asset]));
    const uploads = [];
    for (const file of files) {
      const asset = remote.get(file.name);
      if (asset?.state !== 'uploaded' || asset.size !== file.size || asset.digest !== file.digest) {
        uploads.push({ ...file, replace: Boolean(asset) });
      }
    }
    return uploads;
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const remaining = pending();
      if (!remaining.length) break;
      for (const file of remaining) {
        console.log(`Uploading ${file.name} (attempt ${attempt}/3)`);
        const args = ['release', 'upload', tag, file.path];
        if (file.replace) args.push('--clobber');
        try {
          gh(args);
        } catch (error) {
          // Even a failed request can have stored the complete file. Verify
          // the server's copy before deciding whether this attempt failed.
          console.warn(error.message.slice(0, 300));
        }
      }
      const missing = pending();
      if (missing.length) throw new Error('Unverified release assets: ' + missing.map(f => f.name).join(', '));
      break;
    } catch (error) {
      if (attempt === 3) throw error;
      console.warn(error.message.slice(0, 300));
      await sleep(attempt * 10_000);
    }
  }
  console.log(`Verified ${files.length} release assets for ${tag}`);
}

if (import.meta.main) await uploadReleaseAssets(process.env.RELEASE_TAG);
