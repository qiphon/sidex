'use strict';
const path = require('path');

function resolveModuleSource(ts, file, specifier) {
  const directory = path.dirname(file);
  let config;
  for (let dir = directory; ; dir = path.dirname(dir)) {
    config = ['tsconfig.json', 'jsconfig.json'].map(name => path.join(dir, name)).find(ts.sys.fileExists);
    if (config || dir === path.dirname(dir)) break;
  }
  const options = config && ts.getParsedCommandLineOfConfigFile(config, {}, {
    ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic() {},
  })?.options;
  const resolved = ts.resolveModuleName(specifier, file, options || {
    moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true,
  }, ts.sys).resolvedModule;
  const target = resolved?.resolvedFileName;
  if (!target) return null;
  if (/\.d\.[cm]?ts$/i.test(target)) {
    const map = ts.sys.readFile(target + '.map');
    if (map) {
      try {
        const { sourceRoot = '', sources } = JSON.parse(map);
        if (sources?.length === 1 && typeof sources[0] === 'string') {
          const source = path.resolve(path.dirname(target), sourceRoot, sources[0]);
          if (ts.sys.fileExists(source)) return source;
        }
      } catch { /* Use the declaration if its map is unavailable or invalid. */ }
    }
  }
  return target;
}

module.exports = { resolveModuleSource };
