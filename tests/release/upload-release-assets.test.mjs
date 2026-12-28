import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const tag = 'v0.1.5-preview.266';
const updater = 'SideX.app.tar.gz';

test('native and cross builds create release metadata before the retryable asset upload', () => {
  const { jobs } = Bun.YAML.parse(readFileSync('.github/workflows/release.yml', 'utf8'));
  for (const job of [jobs.build, jobs.preview, jobs['macos-package']]) {
    const index = job.steps.findIndex(s => s.uses?.includes('action-gh-release'));
    const create = job.steps[index];
    const upload = job.steps[index + 1];
    expect(create.with.files).toBeUndefined();
    expect(upload.run).toBe('bun scripts/upload-release-assets.mjs');
    expect(upload.if).toBe("github.job != 'intel-arm-dmg'");
    expect(upload.env.GH_TOKEN).toContain('secrets.GITHUB_TOKEN');
    expect(upload.env.RELEASE_TAG).toContain('steps.version.outputs.tag');
  }
});

function ready(name) {
  return { name, state: 'uploaded', size: name.length, digest: 'sha256:' + new Bun.CryptoHasher('sha256').update(name).digest('hex') };
}

async function fixture(files, check) {
  const { uploadReleaseAssets } = await import('../../scripts/upload-release-assets.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'sidex release '));
  try {
    for (const name of files) writeFileSync(join(directory, name), name);
    const assets = new Map();
    const calls = [];
    const delays = [];
    const run = upload => uploadReleaseAssets(tag, {
      directory,
      sleep: ms => delays.push(ms),
      gh(args) {
        if (args[0] === 'api') {
          expect(args[1]).toBe('repos/{owner}/{repo}/releases/tags/' + tag);
          return JSON.stringify({ assets: [...assets.values()] });
        }
        expect(args.slice(0, 3)).toEqual(['release', 'upload', tag]);
        const name = basename(args[3]);
        calls.push([name, args.includes('--clobber')]);
        upload(name);
      },
    });
    await check({ run, assets, calls, delays });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('a GitHub 502 retries only the incomplete updater and preserves the DMG and signature', () =>
  fixture(['SideX.dmg', updater, updater + '.sig'], async ({ run, assets, calls, delays }) => {
    for (const name of ['SideX.dmg', updater + '.sig', 'other-platform.deb']) assets.set(name, ready(name));
    await run(name => {
      if (calls.length === 1) {
        assets.set(name, { name, state: 'starter', size: 0 });
        throw new Error('HTTP 502 Unicorn!');
      }
      assets.set(name, ready(name));
    });
    expect(calls).toEqual([[updater, false], [updater, true]]);
    expect(delays).toHaveLength(1);
  }));

test('an upload accepted before a connection reset is verified without re-uploading', () =>
  fixture([updater], async ({ run, assets, calls }) => {
    await run(name => {
      assets.set(name, ready(name));
      throw new Error('connection reset');
    });
    expect(calls).toEqual([[updater, false]]);
  }));

test('a lost response on the last attempt still verifies the upload and does not block other assets', () =>
  fixture([updater, updater + '.sig'], async ({ run, assets, calls }) => {
    let attempts = 0;
    await run(name => {
      if (name === updater) {
        if (++attempts === 3) assets.set(name, ready(name));
        throw new Error('connection reset');
      }
      assets.set(name, ready(name));
    });
    expect(attempts).toBe(3);
    expect(calls.filter(([name]) => name.endsWith('.sig'))).toHaveLength(1);
  }));

test('a persistent same-size checksum mismatch fails after bounded retries', () =>
  fixture([updater], async ({ run, assets, calls, delays }) => {
    await expect(run(name => assets.set(name, { ...ready(name), digest: 'sha256:bad' }))).rejects.toThrow(updater);
    expect(calls).toHaveLength(3);
    expect(delays).toHaveLength(2);
  }));

test('empty artifact directories cannot publish successfully', () =>
  fixture([], async ({ run, calls }) => {
    await expect(run()).rejects.toThrow(/no release assets/i);
    expect(calls).toHaveLength(0);
  }));
