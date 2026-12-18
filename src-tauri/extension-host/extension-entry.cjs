'use strict';

const fs = require('fs');
const path = require('path');

// VS Code joins main/browser to the extension URI, even for "/dist/...".
// Keep in sync with sidex_extensions::manifest::manifest_entry_exists.
function resolveExtensionEntry(root, entry) {
  if (typeof entry !== 'string') return undefined;
  const parts = entry.split(/[\\/]/).filter(part => part && part !== '.');
  if (!parts.length || parts.includes('..') || entry.includes(':')) return undefined;
  const target = path.join(root, ...parts);
  if (fs.existsSync(target)) return target;
  return fs.existsSync(target + '.js') ? target + '.js' : undefined;
}

module.exports = { resolveExtensionEntry };
