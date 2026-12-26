'use strict';

const vscode = require('vscode');

exports.activate = context => {
  const info = {
    worker: typeof WorkerGlobalScope === 'function' && self instanceof WorkerGlobalScope,
    process: typeof process,
    document: typeof document,
    self: typeof self,
  };
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
  item.text = 'Browser Worker: ' + info.worker;
  item.show();
  context.subscriptions.push(item, vscode.commands.registerCommand('check.browser.info', () => info));
};
