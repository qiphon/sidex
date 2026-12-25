import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import { URI } from '../../src/vs/base/common/uri.ts';
import { IMarkerData, MarkerSeverity } from '../../src/vs/platform/markers/common/markers.ts';

const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
const methods = source.slice(source.indexOf('private static readonly _DIAG_OWNER'), source.indexOf('private async _onApplyEdit('));
const { code } = await transform(`class TauriExtensionHostContribution { ${methods} }`, { loader: 'ts' });
const Host = new Function('URI', 'MarkerSeverity', `${code}\nreturn TauriExtensionHostContribution;`)(URI, MarkerSeverity);

function markerCodes(codes, owner) {
  const host = new Host();
  let markers;
  host.markerService = { changeOne(_owner, _resource, values) { markers = values; } };
  host._onDiagnosticsChanged('file:///app.ts', codes.map(code => ({ message: 'diagnostic', severity: 0, code })), owner);
  // The Problems view computes a key for every marker, including those from native diagnostics.
  for (const marker of markers) {
    IMarkerData.makeKey(marker);
  }
  return markers.map(marker => marker.code);
}

test('numeric diagnostic codes are safe for the Problems view and retain zero', () => {
  expect(markerCodes([2304, 0, 'TS123'], 'sidex.typescript')).toEqual(['2304', '0', 'TS123']);
});

test('linked diagnostic codes preserve their target across extension host serialization', () => {
  const target = { scheme: 'https', authority: 'example.org', path: '/docs', fragment: 'rule' };
  const [code] = markerCodes([{ value: 123, target }]);
  expect(code.value).toBe('123');
  expect(code.target).toBeInstanceOf(URI);
  expect(code.target.toString()).toBe('https://example.org/docs#rule');
});

test('incomplete diagnostic codes retain usable text and skip missing values', () => {
  expect(markerCodes([{ value: 'lint' }, {}, null])).toEqual(['lint', undefined, undefined]);
});
