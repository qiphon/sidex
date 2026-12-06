import { openSync, readSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';

const languages = ['typescript', 'rust', 'go', 'python', 'cpp'];
const componentMagic = Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]);

export function verifyReleaseWasm(root = resolve(import.meta.dir, '..')) {
  const release = join(root, 'extensions-rust', 'target', 'wasm32-wasip2', 'release');
  return languages.map(language => {
    const file = join(release, `${language}_language_extension.wasm`);
    let fd;
    try {
      fd = openSync(file, 'r');
      const header = Buffer.alloc(componentMagic.length);
      if (readSync(fd, header, 0, header.length, 0) !== header.length || !header.equals(componentMagic)) {
        throw new Error('invalid WASM component header');
      }
      return file;
    } catch (error) {
      throw new Error(`Missing or invalid ${language} WASM component: ${error.message}`, { cause: error });
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
}

if (import.meta.main) {
  const files = verifyReleaseWasm();
  console.log(`Verified ${files.length} release WASM components`);
}
