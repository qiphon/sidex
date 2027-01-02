import { test } from 'bun:test';
import { appendFileSync } from 'node:fs';

// Only the isolated coverage run records evidence. A declared test that did
// not run (or a failing assertion) must never count as behavioral coverage.
export function apiCase(ids, name, run, timeout) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.trim())) {
    throw new TypeError('Expected at least one VS Code API name');
  }
  test(name, async () => {
    await run();
    const trace = process.env.SIDEX_API_RESULTS;
    if (trace) appendFileSync(trace, JSON.stringify({ name, ids: [...new Set(ids)] }) + '\n');
  }, timeout);
}
