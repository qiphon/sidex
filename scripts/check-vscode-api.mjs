// bun scripts/check-vscode-api.mjs [path/to/vscode.d.ts]
// This is a runtime surface check, not a behavioral compatibility test.
import ts from 'typescript';
import { cleanupBunVscodeShim, prepareBunVscodeShim } from '../src-tauri/extension-host/bun-vscode-shim.cjs';

const file = process.argv[2] ?? 'src/vscode-dts/vscode.d.ts';
const source = ts.createSourceFile(file, await Bun.file(file).text(), ts.ScriptTarget.Latest, true);
const root = source.statements.find(s => ts.isModuleDeclaration(s) && s.name.text === 'vscode');
if (!root || source.parseDiagnostics.length) throw new Error('Expected a valid vscode.d.ts');

let checked = 0;
const issues = new Set();
function members(declaration, target, prefix) {
  const isEnum = ts.isEnumDeclaration(declaration);
  let value = 0;
  for (const member of declaration.members) {
    const name = member.name?.text;
    if (!name || member.modifiers?.some(m => m.kind === ts.SyntaxKind.PrivateKeyword)) continue;
    const isStatic = isEnum || member.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword);
    if (!isStatic && !ts.isMethodDeclaration(member)) continue;
    checked++;
    const owner = isStatic ? target : target?.prototype;
    if (!owner || !(name in owner)) issues.add(prefix + name);
    if (!isEnum) continue;
    if (member.initializer) {
      const expr = member.initializer;
      if (ts.isStringLiteral(expr)) value = expr.text;
      else if (Number.isFinite(Number(expr.getText()))) value = Number(expr.getText());
      else value = undefined;
    }
    if (value !== undefined && owner && owner[name] !== value) issues.add(prefix + name + ' expected ' + value);
    if (typeof value === 'number') value++;
  }
}

function walk(body, target, prefix) {
  for (const statement of body.statements) {
    const names = ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.map(d => d.name.text)
      : ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement) ||
        ts.isModuleDeclaration(statement) || ts.isFunctionDeclaration(statement)
        ? [statement.name.text] : [];
    for (const name of names) {
      checked++;
      if (!target || !Object.hasOwn(target, name)) issues.add(prefix + name);
      if (ts.isModuleDeclaration(statement)) walk(statement.body, target?.[name], prefix + name + '.');
      if (ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
        members(statement, target?.[name], prefix + name + '.');
      }
    }
  }
}

const shim = prepareBunVscodeShim();
try {
  process.env.SIDEX_BUN_SHIM_DIR = shim.root;
  require('../src-tauri/extension-host/host.cjs');
  walk(root.body, globalThis.__sidex_vscode_shim__, '');
  console.log(`Checked ${checked} runtime declarations and members in ${file}. ${issues.size} differences.`);
  for (const issue of issues) console.error(issue);
  if (issues.size) process.exitCode = 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  cleanupBunVscodeShim(shim.root);
}
