import { expect, test } from 'bun:test';
import { catalog, compare, reference, sdk } from './inventory.mjs';
import { probe } from './runtime.mjs';

const cases = catalog(await Bun.file(reference).text());
const signatures = compare(cases, catalog(await Bun.file(sdk).text()));
const runtime = probe(cases);
if (process.env.SIDEX_API_CHECKS) await Bun.write(process.env.SIDEX_API_CHECKS, JSON.stringify([...runtime]));
for (const c of cases) {
  const check = runtime.get(c.id);
  test(c.id + ' · ' + check.status + ' · ' + c.signature, () => {
    expect(signatures.get(c.id)).toBe('match');
    expect(check, check.detail ?? c.signature).toBeDefined();
    expect(['missing', 'error'].includes(check.status), check.detail ?? c.signature).toBe(false);
  });
}
