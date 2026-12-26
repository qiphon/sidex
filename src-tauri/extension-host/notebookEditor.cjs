'use strict';

const { randomBytes } = require('node:crypto');

function escape(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// The script is fixed. Cell text, language ids and outputs only appear as
// escaped text nodes. Never render notebook-supplied HTML, markdown or scripts.
function notebookHtml(notebook, selections) {
  const nonce = randomBytes(24).toString('hex');
  const sections = notebook.getCells().map(({ index, document, outputs }) => {
    const selected = selections.some(range => range.start <= index && index < range.end);
    const output = outputs.flatMap(output => output?.items ?? [])
      .filter(item => item?.mime === 'text/plain' && item.data instanceof Uint8Array)
      .map(item => escape(new TextDecoder().decode(item.data))).join('\n');
    // The Webview parses and serializes HTML before the browser parses it
    // again. A space (removed below) protects all leading newlines.
    return `<section data-index="${index}" class="${selected ? 'selected' : ''}">
      <header><strong>${index + 1} · ${escape(document.languageId)}</strong>
        <button data-action="delete">Delete cell</button></header>
      <textarea spellcheck="false" aria-label="Cell ${index + 1}" rows="${Math.max(2, Math.min(20, document.lineCount))}"> ${escape(document.getText())}</textarea>
      ${output ? '<pre>' + output + '</pre>' : ''}
    </section>`;
  }).join('');
  const html = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<style nonce="${nonce}">
  body { padding: 0 16px 24px; color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  nav, header { display: flex; gap: 8px; align-items: center; padding: 8px 0; }
  nav { position: sticky; top: 0; background: var(--vscode-editor-background); }
  button { cursor: pointer; border: none; padding: 5px 10px; border-radius: 3px;
    background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button[data-action="save"] { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  section { margin-top: 12px; padding: 0 12px 12px; border-left: 3px solid var(--vscode-panel-border); scroll-margin-top: 48px; }
  section.selected { border-left-color: var(--vscode-focusBorder); }
  header strong { margin-right: auto; }
  textarea, pre { font: var(--vscode-editor-font-size) var(--vscode-editor-font-family); }
  textarea { resize: vertical; width: 100%; box-sizing: border-box; padding: 8px; color: inherit;
    border: 1px solid var(--vscode-panel-border); background: var(--vscode-input-background); }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
</style></head>
<body><nav>
  <button data-action="save">Save</button>
  <button data-action="code">+ Code</button><button data-action="markup">+ Markdown</button>
  <span role="status">${notebook.isDirty ? 'Unsaved changes' : ''}</span>
</nav>${sections}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  for (const editor of document.querySelectorAll('textarea')) editor.defaultValue = editor.defaultValue.slice(1);
  const status = document.querySelector('[role=status]');
  const send = (type, index, value) => vscode.postMessage({ nonce: '${nonce}', type, index, value });
  const indexOfCell = element => Number(element.closest('section')?.dataset.index);
  document.addEventListener('input', event => {
    if (event.target.tagName !== 'TEXTAREA') return;
    status.textContent = 'Unsaved changes';
    send('edit', indexOfCell(event.target), event.target.value);
  });
  document.addEventListener('focusin', event => {
    if (event.target.tagName === 'TEXTAREA') send('select', indexOfCell(event.target));
  });
  document.addEventListener('click', event => {
    const action = event.target.dataset.action;
    if (action) send(action, action === 'delete' ? indexOfCell(event.target) : undefined);
  });
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      send('save');
    }
  });
  window.addEventListener('message', ({ data }) => {
    if (data?.nonce !== '${nonce}') return;
    if (data.type === 'status') status.textContent = data.message;
    if (data.type === 'select') {
      for (const section of document.querySelectorAll('section')) {
        section.classList.toggle('selected', data.indices.includes(Number(section.dataset.index)));
      }
    }
    if (data.type === 'reveal') document.querySelectorAll('section')[data.index]?.scrollIntoView();
  });
</script></body></html>`;
  return { nonce, html };
}

module.exports = { notebookHtml };
