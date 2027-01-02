// Retain the original gaps as independent regression checks. Baseline method
// coverage alone cannot close one of these findings. Each API must be named
// by the scenario that ran successfully in this invocation.
const regressions = [
  [['workspace.openNotebookDocument', 'NotebookDocument.isClosed'], 'Notebook documents, selectors',
    '同一 URI 在不同窗口分别维护未保存的单元格、文档和关闭状态。'],
  [['NotebookController.createNotebookCellExecution'], 'Simultaneous notebook executions',
    '两个窗口同时运行同一 Notebook，可以分别中断执行和释放控制器。'],
  [['notebooks.createRendererMessaging', 'NotebookRendererMessaging.onDidReceiveMessage', 'NotebookRendererMessaging.postMessage'],
    'Only declared notebook renderer entrypoints',
    '只加载已声明的渲染器，双向消息按窗口和编辑器路由。关闭视图会解除绑定。'],
  [['window.registerCustomEditorProvider', 'CustomEditorProvider.backupCustomDocument'], 'reopening a saved editor layout',
    '恢复编辑器布局时按所有者和资源绑定原面板。两个独立宿主验证了工作区备份的写入和恢复。'],
  [['FileSystem.copy', 'FileSystem.rename'], 'cross-provider staging rolls back',
    '跨文件系统复制或移动时先暂存内容，覆盖和删除失败后尝试恢复原数据。'],
  [['FileSystem.delete'], 'trash routes a literal path',
    '本地回收站操作使用平台服务，失败时拒绝永久删除。Linux 实测，macOS 和 Windows 验证调用参数。'],
  [['workspace.updateWorkspaceFolders'], 'mixed workspace snapshots',
    '本地和远程工作区根目录保留 URI、顺序和名称。过时的修改请求会被拒绝。'],
  [['SecretStorage.get', 'SecretStorage.store', 'SecretStorage.delete', 'SecretStorage.keys'], 'native secret requests',
    '桌面宿主通过私有管道访问原生钥匙串，按扩展和配置档案隔离。自动测试使用替代存储，不读取个人钥匙串。'],
  [['chat.createChatParticipant', 'ChatResponseStream.markdown', 'ChatResponseStream.filetree', 'ChatResponseStream.anchor'],
    'Participant rich parts',
    '浮动聊天按顺序展示 Markdown、文件树和可跳转链接，并处理按钮、后续操作与过滤提示。'],
  [['TreeDragAndDropController.handleDrag', 'TreeDragAndDropController.handleDrop'], 'Tree drag and drop preserves',
    '多文件拖放保留同类型的各个文件，按需读取字节，传递完成后释放临时句柄。']
];
const telemetry = ['TelemetryLogger.logUsage', 'TelemetryLogger.logError', 'TelemetryLogger.logError#2',
  'TelemetrySender.sendEventData', 'TelemetrySender.sendErrorData', 'TelemetrySender.flush'];

export function annotate(result) {
  const cases = new Map(result.cases.map(row => [row.id, row]));
  const get = id => {
    if (!cases.has(id)) throw Error('Unknown finding ' + id);
    return cases.get(id);
  };
  for (const id of telemetry) {
    get(id).limitation = { kind:'policy', detail:'SideX 始终关闭遥测。记录和释放时都不会调用发送器。' };
  }
  for (const [ids, scenario, detail] of regressions) {
    for (const id of ids) {
      const row = get(id);
      row.limitation = row.evidence.some(test => test.startsWith(scenario))
        ? { kind:'resolved', detail }
        : { kind:'partial', detail:'本次缺少针对以下场景的回归证据。' + detail };
    }
  }
  const groups = {
    functions: row => row.kind === 'function',
    classMethods: row => row.kind === 'method' && row.owner === 'class',
    interfaceMethods: row => row.kind === 'method' && row.owner === 'interface',
    events: row => row.kind === 'event',
    properties: row => row.kind === 'property',
    constructors: row => row.kind === 'constructor',
    constants: row => row.kind === 'constant'
  };
  const missing = [];
  for (const [name, matches] of Object.entries(groups)) {
    const rows = result.cases.filter(matches);
    const uncovered = rows.filter(row => !row.evidence.length);
    result.summary[name] = { total:rows.length, tested:rows.length - uncovered.length };
    missing.push(...uncovered);
  }
  for (const kind of ['partial','resolved','policy']) {
    result.summary[kind] = result.cases.filter(row => row.limitation?.kind === kind).length;
  }
  if (missing.length) throw Error('Missing behavior assertions for ' + missing.map(row => row.id).join(', '));
}
