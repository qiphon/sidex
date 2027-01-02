import ts from 'typescript';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { render } from './render.mjs';

export const upstream = '23887b79a94234b2e7f0f37c477e07a75edb62f5';
export const reference = 'tests/vscode-api/reference/vscode.d.ts';
export const sdk = 'src/vscode-dts/vscode.d.ts';
const compact = value => value.replace(/\s+/g, ' ').trim();
const has = (node, flag) => (ts.getCombinedModifierFlags(node) & flag) !== 0;
const group = node => ts.isClassDeclaration(node) ? 'class'
  : ts.isInterfaceDeclaration(node) ? 'interface'
  : ts.isEnumDeclaration(node) ? 'enum'
  : ts.isModuleDeclaration(node) ? 'namespace' : undefined;

function stepsFor(row) {
  const { api, parent, kind, inputs, returns, expected } = row;
  const args = inputs.map(p => p.name + (p.optional ? '?' : '') + ' ∈ ' + p.type).join('，');
  const invoke = '按 ' + row.signature + ' 调用' + (args ? '，传入 ' + args : '');
  const steps = {
    namespace: ['通过扩展入口加载 vscode.' + api, '逐一访问声明中的导出并检查值类型', '重复导入应保留同一注册和事件状态'],
    class: ['加载 vscode.' + api, '用公开构造签名或工厂获取实例，检查继承和静态成员', '创建第二个实例，检查两者可变状态互不影响'],
    enum: ['加载 vscode.' + api, '逐项核对声明的键和值，包含零值与字符串枚举', '序列化后反序列化，枚举值应保持一致'],
    constant: ['读取 vscode.' + api, '与声明中的 ' + JSON.stringify(expected) + ' 严格比较', '检查值类型为 ' + typeof expected + '，不能把数字和字符串混用'],
    constructor: ['加载 ' + api + ' 所属的类', invoke, '检查返回值为 ' + parent + ' 实例，逐项核对公开字段和可选参数的默认值'],
    interface: ['从宿主获取或在测试扩展中实现 ' + api, '实现全部必需字段并检查回调类型和继承关系', '分别省略可选字段和提供有效值，检查使用方对两种情况的处理'],
    type: ['在扩展编译夹具中引用 ' + api, '按 ' + row.signature + ' 构造合法值并检查赋值', '对各个联合分支和约束边界分别检查类型诊断'],
    event: ['为 ' + api + ' 注册两个监听器', '触发对应状态变化，检查两个监听器的载荷都符合 ' + returns, '释放一个订阅后再次触发，只有剩余订阅收到通知，最后释放全部订阅'],
    property: ['取得 ' + (parent || 'vscode') + ' 并读取 ' + api,
      '核对 ' + returns + (row.optional ? '，同时覆盖字段缺省' : '，必需值不得缺失'),
      row.readonly ? '验证扩展不能通过类型检查写入只读字段' : '对可写字段进行赋值和回读，检查类型及相邻字段不变']
  }[kind] ?? ['取得 ' + api + ' 的调用方与受控依赖', invoke,
    '核对' + (/Thenable|Promise/.test(returns) ? '异步完成结果' : '返回值') + '符合 ' + returns + '，检查文档所述副作用'];
  if (inputs.some(p => p.optional)) steps.push('省略 ' + inputs.filter(p => p.optional).map(p => p.name).join('、') + ' 后重试，验证默认行为');
  if (inputs.some(p => p.type.includes('CancellationToken'))) steps.push('分别在调用前和调用中取消，检查迟到的结果不会修改现有状态');
  if (returns === 'Disposable') steps.push('连续释放两次，再次触发请求，原回调不得继续运行');
  return steps;
}

// Keep overloads separate. An interface member is not a namespace export,
// and a language service callback is not a method on the extension host.
export function catalog(text) {
  const source = ts.createSourceFile('vscode.d.ts', text, ts.ScriptTarget.Latest, true);
  const module = source.statements.find(s => ts.isModuleDeclaration(s) && s.name.text === 'vscode');
  if (!module || !ts.isModuleBlock(module.body) || source.parseDiagnostics.length) throw Error('Invalid vscode.d.ts');
  const all = [];
  const counts = new Map();
  function add(node, parent, owner, documentationNode = node, expected) {
    if (has(node, ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) return;
    const name = ts.isConstructorDeclaration(node) ? 'constructor' : ts.isCallSignatureDeclaration(node) ? '[call]'
      : ts.isIndexSignatureDeclaration(node) ? '[index]' : node.name?.getText(source);
    if (!name) throw Error('Unhandled declaration ' + node.getText(source));
    const api = parent ? parent + '.' + name : name;
    const index = (counts.get(api) ?? 0) + 1;
    counts.set(api, index);
    const id = api + (index > 1 ? '#' + index : '');
    const bodyKind = group(node);
    const returns = compact(node.type?.getText(source) ?? (ts.isConstructorDeclaration(node) ? parent : ''));
    const kind = bodyKind ?? (ts.isTypeAliasDeclaration(node) ? 'type' : ts.isEnumMember(node) ? 'constant'
      : ts.isConstructorDeclaration(node) ? 'constructor' : ts.isFunctionDeclaration(node) ? 'function'
      : ts.isMethodDeclaration(node) || ts.isMethodSignature(node) || ts.isCallSignatureDeclaration(node) ? 'method'
      : /^Event</.test(returns) ? 'event' : 'property');
    const signature = compact(bodyKind ? source.text.slice(node.getStart(source),
      (node.members ?? node.body.statements).pos - 1) : node.getText(source));
    const documentation = (documentationNode.jsDoc ?? []).map(doc => doc.getText(source)
      .replace(/^\/\*\*|\*\/$/g, '').replace(/^\s*\* ?/gm, '').trim()).join('\n');
    const row = {
      id, api, name, parent, owner, kind, signature, documentation,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      static: has(node, ts.ModifierFlags.Static), readonly: has(node, ts.ModifierFlags.Readonly),
      optional: !!node.questionToken, expected, returns,
      allowsUndefined: kind === 'property' && !!node.type && ts.isUnionTypeNode(node.type)
        && node.type.types.some(t => t.kind === ts.SyntaxKind.UndefinedKeyword),
      inputs: (node.parameters ?? []).map(p => ({
        name: p.name.getText(source), type: compact(p.type?.getText(source) ?? 'any'), optional: !!p.questionToken || !!p.dotDotDotToken
      }))
    };
    row.steps = stepsFor(row);
    all.push(row);
    if (ts.isModuleDeclaration(node)) walk(node.body, api);
    let value = 0;
    for (const child of node.members ?? []) {
      if (ts.isEnumMember(child)) {
        const expr = child.initializer;
        if (expr) value = ts.isStringLiteral(expr) ? expr.text : Number(expr.getText(source));
        if (typeof value === 'number' && !Number.isFinite(value)) throw Error('Unsupported enum expression ' + child.getText(source));
        add(child, api, bodyKind, child, value);
        if (typeof value === 'number') value++;
      } else add(child, api, bodyKind);
    }
  }
  function walk(body, prefix) {
    for (const stmt of body.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const item of stmt.declarationList.declarations) add(item, prefix, 'namespace', stmt);
      } else add(stmt, prefix, 'namespace');
    }
  }
  walk(module.body, '');
  return all;
}

// Exact declaration drift is an investigation signal, not a verdict about
// assignability. Match signatures independent of their order within an overload set.
export function compare(cases, local) {
  const signatures = new Map();
  const key = c => [c.owner, c.kind, c.signature, JSON.stringify(c.expected)].join('|');
  for (const c of local) {
    if (!signatures.has(c.api)) signatures.set(c.api, new Set());
    signatures.get(c.api).add(key(c));
  }
  return new Map(cases.map(c => [c.id, !signatures.has(c.api) ? 'absent' : signatures.get(c.api).has(key(c)) ? 'match' : 'signature']));
}

const type = { status: 'type' };
const shape = { status: 'shape' };
function inspect(row, api, instances) {
  if (['interface', 'type'].includes(row.kind) || row.name === '[index]' || row.name === '[call]') return type;
  let target = row.parent ? api[row.parent] : api;
  if (row.owner === 'interface') {
    if (!Object.hasOwn(instances, row.parent)) return type;
    target = instances[row.parent];
  } else if (row.owner === 'class' && !row.static && row.kind !== 'constructor') {
    target = instances[row.parent] ?? target?.prototype;
    if (!instances[row.parent] && row.kind === 'property' && !(row.name in (target ?? {}))) return { status: 'unobserved' };
  }
  const key = row.name === '[Symbol.iterator]' ? Symbol.iterator : row.name;
  if (row.kind === 'constructor') return typeof target === 'function' ? shape : { status: 'missing' };
  // A fallback Proxy/getter must not make an undeclared export pass.
  const present = target != null && (row.owner === 'namespace' ? Object.hasOwn(target, key) : key in Object(target));
  if (!present) return { status: row.optional ? 'optional' : 'missing' };
  const actual = target[key];
  if (row.kind === 'constant') return actual === row.expected ? { status: 'value' } : { status: 'error', detail: 'Expected ' + row.expected };
  if (actual === undefined && row.optional) return { status: 'optional' };
  if (actual === undefined && row.allowsUndefined) return shape;
  let expected = ['class', 'method', 'function', 'event'].includes(row.kind) ? 'function'
    : ['namespace', 'enum'].includes(row.kind) ? 'object'
    : ['string', 'boolean', 'number'].includes(row.returns) ? row.returns : undefined;
  if (expected && (typeof actual !== expected || actual === null)) return { status: 'error', detail: 'Expected ' + expected + ', got ' + typeof actual };
  if (actual === undefined && !/\b(any|void|unknown)\b/.test(row.returns)) return { status: 'missing' };
  if (typeof actual === 'function' && ['method', 'function', 'event'].includes(row.kind) &&
      /(?:=>\s*(?:noopDisposable|undefined|\{\s*\})$|^[\w$]+\([^()]*\)\s*\{\s*\}$)/.test(String(actual).trim())) {
    return { status: 'review', detail: 'Possible no-op, check the contract and privacy policy' };
  }
  return shape;
}

export function inspectRuntime(cases, api, instances = {}) {
  return new Map(cases.map(c => {
    try { return [c.id, inspect(c, api, instances)]; }
    catch (error) { return [c.id, { status: 'error', detail: error.name + ' reading the export' }]; }
  }));
}

function tally(rows, key) {
  const counts = Object.create(null);
  for (const row of rows) {
    const name = key(row);
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

export function report(cases, local, checks, evidence) {
  const names = new Set(cases.map(c => c.api));
  const known = new Set(cases.map(c => c.id));
  const runs = new Map();
  for (const { name, ids } of evidence) {
    for (const id of ids) {
      if (!known.has(id)) throw Error('Unknown API in ' + name + ' — ' + id);
      if (!runs.has(id)) runs.set(id, new Set());
      runs.get(id).add(name);
    }
  }
  const signatures = compare(cases, local);
  const rows = cases.map(c => ({
    ...c, sdk: signatures.get(c.id),
    check: checks.get(c.id), evidence: [...(runs.get(c.id) ?? [])]
  }));
  const additional = [...new Set(local.map(c => c.api).filter(name => !names.has(name)))];
  return { upstream, summary: {
    total: rows.length, unique: names.size, sdk: tally(rows, r => r.sdk),
    runtime: tally(rows, r => r.check.status), behavior: rows.filter(r => r.evidence.length).length,
    kinds: tally(rows, r => r.kind)
  }, additional, cases: rows };
}

export async function writeReport(dir, result) {
  await mkdir(dir, { recursive: true });
  result = { ...result, license: await Bun.file('tests/vscode-api/reference/LICENSE.txt').text() };
  await Bun.write(join(dir, 'cases.json'), JSON.stringify(result, null, 2) + '\n');
  await Bun.write(join(dir, 'index.html'), render(result));
}
