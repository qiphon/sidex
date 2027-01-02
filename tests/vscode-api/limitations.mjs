// Audited end-to-end limitations. Remove an entry only when its specific
// scenario passes through the desktop bridge, beyond the basic API tests.
const findings = [
  ['policy', ['TelemetryLogger.logUsage', 'TelemetryLogger.logError', 'TelemetryLogger.logError#2',
    'TelemetrySender.sendEventData', 'TelemetrySender.sendErrorData', 'TelemetrySender.flush'],
    'SideX 始终关闭遥测。验证记录和释放时都没有调用发送器，保留此隐私策略。'],
  ['partial', ['workspace.openNotebookDocument', 'NotebookDocument.isClosed', 'NotebookController.createNotebookCellExecution'],
    '多个窗口打开同一 URI 时，宿主按 URI 缓存 Notebook。两个窗口的未保存内容不同，可能影响原文档的存活状态和执行队列。'],
  ['partial', ['notebooks.createRendererMessaging', 'NotebookRendererMessaging.onDidReceiveMessage', 'NotebookRendererMessaging.postMessage'],
    '已检查渲染器归属和消息权限。内置 Notebook 查看器尚未加载第三方渲染器，没有接收者时发送返回 false。待验证双向消息和指定编辑器路由。'],
  ['partial', ['window.registerCustomEditorProvider', 'CustomEditorProvider.backupCustomDocument'],
    '可从命令面板打开扩展编辑器，已验证撤销、重做、保存、另存为和还原。有工作区存储时，修改后静置一秒会请求备份。尚未验证重启后自动重开和恢复。'],
  ['partial', ['FileSystem.copy', 'FileSystem.rename'],
    '仍需验证跨文件系统提供器的复制、移动和失败回滚。'],
  ['partial', ['FileSystem.delete'],
    '本地文件尚未接入系统回收站。请求 useTrash 时返回不可用，禁止降级为永久删除。'],
  ['partial', ['workspace.updateWorkspaceFolders'],
    '只支持编辑本地文件夹列表。已验证混合远程根目录拒绝修改。'],
  ['partial', ['SecretStorage.get', 'SecretStorage.store', 'SecretStorage.delete', 'SecretStorage.keys'],
    '当前 Bun 扩展宿主只在内存中保管扩展的 SecretStorage。重启后的安全持久化需要单独验证。'],
  ['partial', ['chat.createChatParticipant', 'ChatResponseStream.markdown', 'ChatResponseStream.filetree', 'ChatResponseStream.anchor'],
    '通过命令面板选择扩展和模型，分段响应以文本汇总展示。与主聊天面板的富文本显示、链接跳转和内联文件树仍有差距。'],
  ['partial', ['TreeDragAndDropController.handleDrag', 'TreeDragAndDropController.handleDrop'],
    '已接入树视图文本和 text/uri-list 拖放。拖入本地文件时读取文件对象内容仍待支持。']
];

export function annotate(result) {
  const cases = new Map(result.cases.map(row => [row.id, row]));
  for (const [kind, ids, detail] of findings) {
    for (const id of ids) {
      const row = cases.get(id);
      if (!row) throw Error('Unknown finding ' + id);
      row.limitation = { kind, detail };
    }
  }
  const total = rows => ({ total: rows.length, tested: rows.filter(row => row.evidence.length).length });
  const functions = result.cases.filter(row => row.kind === 'function');
  const methods = result.cases.filter(row => row.owner === 'class' && row.kind === 'method');
  const callbacks = result.cases.filter(row => row.owner === 'interface' && row.kind === 'method');
  result.summary.functions = total(functions);
  result.summary.classMethods = total(methods);
  result.summary.interfaceMethods = total(callbacks);
  result.summary.partial = result.cases.filter(row => row.limitation?.kind === 'partial').length;
  result.summary.policy = result.cases.filter(row => row.limitation?.kind === 'policy').length;
  const missing = [...functions, ...methods, ...callbacks].filter(row => !row.evidence.length);
  if (missing.length) throw Error('Missing behavior assertions for ' + missing.map(row => row.id).join(', '));
}
