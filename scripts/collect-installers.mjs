import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

export function collectInstallers(root, target, { signed = false } = {}) {
  const windows = target.endsWith('-windows-msvc');
  const formats = windows ? [['nsis', '-setup.exe']] : [['deb', '.deb'], ['rpm', '.rpm'], ['appimage', '.AppImage']];
  const optional = windows ? ['-setup.exe.sig', '.exe.zip', '.exe.zip.sig'] : ['.AppImage.sig', '.AppImage.tar.gz', '.AppImage.tar.gz.sig'];
  const files = [];
  for (const [dir, suffix] of formats) {
    const folder = join(root, 'target', target, 'release', 'bundle', dir);
    const names = readdirSync(folder);
    if (!names.some(name => name.endsWith(suffix))) throw new Error('Missing ' + suffix + ' installer in ' + folder);
    for (const name of names.filter(n => n.endsWith(suffix) || optional.some(ext => n.endsWith(ext)))) {
      if (signed && (dir === 'nsis' || dir === 'appimage') && name.endsWith(suffix) && !names.includes(name + '.sig')) {
        throw new Error('Missing release signature for ' + name);
      }
      const path = join(folder, name);
      const info = statSync(path);
      if (!info.isFile() || !info.size) throw new Error('Invalid release file: ' + path);
      files.push(path);
    }
  }
  const dest = join(root, 'dist-artifacts');
  mkdirSync(dest, {recursive:true});
  for (const file of files) copyFileSync(file, join(dest, basename(file)));
}

if (import.meta.main) collectInstallers(process.cwd(), process.argv[2], { signed: true });
