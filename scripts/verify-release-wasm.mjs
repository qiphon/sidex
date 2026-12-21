import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const languages = ['typescript', 'rust', 'go', 'python', 'cpp'];
const componentMagic = Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]);
/** Rust 1.98 guests are tested through WASI 0.2.9 on Wasmtime 48.0.12. */
const maxWasiPatch = 9;

export function verifyReleaseWasm(root = resolve(import.meta.dir, '..')) {
  const release = join(root, 'extensions-rust', 'target', 'wasm32-wasip2', 'release');
  return languages.map(language => {
    const file = join(release, `${language}_language_extension.wasm`);
    try {
      const binary = readFileSync(file);
      if (!binary.subarray(0, componentMagic.length).equals(componentMagic)) {
        throw new Error('invalid WASM component header');
      }
      for (const match of binary.toString('latin1').matchAll(/wasi:[a-z0-9-]+\/[a-z0-9-]+@0\.2\.(\d+)/g)) {
        if (Number(match[1]) > maxWasiPatch) {
          throw new Error(`WASI import ${match[0]} exceeds tested host WASI 0.2.${maxWasiPatch}`);
        }
      }
      return file;
    } catch (error) {
      throw new Error(`Missing or invalid ${language} WASM component: ${error.message}`, { cause: error });
    }
  });
}

if (import.meta.main) {
  const files = verifyReleaseWasm();
  console.log(`Verified ${files.length} release WASM components`);
}
