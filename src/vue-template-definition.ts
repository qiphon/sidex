// Resolve template coordinates against the current (possibly unsaved) SFC.
import ts from 'typescript';

type Span = [number, number];
const identifier = /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/gu;
const htmlTokens = /<!--[\s\S]*?(?:-->|$)|{{[\s\S]*?(?:}}|$)|<\/?[\w:-]+(?:[^"'<>]|"[^"]*"|'[^']*')*>/g;
const attributes = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
const voidTag = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;

export function vueTemplateDefinition(source: string, offset: number): Span | undefined {
	const scripts: { start: number; text: string; setup: boolean }[] = [];
	const stack: { tag: string; locals: Map<string, Span> }[] = [];
	let lookup: string | undefined;
	let local: Span | undefined;
	function resolveName(name: string) {
		lookup = name;
		for (let i = stack.length - 1; i >= 0; i--) {
			local = stack[i].locals.get(name);
			if (local) { break; }
		}
	}
	function expression(text: string, start: number) {
		if (offset < start || offset >= start + text.length) { return; }
		const file = ts.createSourceFile('expression.ts', '(' + text + ')', ts.ScriptTarget.Latest, true);
		function visit(node: ts.Node) {
			if (ts.isIdentifier(node) && node.getStart(file) <= offset - start + 1 && node.end > offset - start + 1) {
				if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) { return; }
				resolveName(node.text);
			} else { ts.forEachChild(node, visit); }
		}
		visit(file);
	}
	const tokens = new RegExp(htmlTokens);
	let match;
	while ((match = tokens.exec(source))) {
		const token = match[0];
		if (token.startsWith('<!--')) { continue; }
		if (token.startsWith('{{')) {
			if (stack[0]?.tag === 'template') { expression(token.slice(2, -2), match.index + 2); }
			continue;
		}
		const tag = /^<\/?([\w:-]+)/.exec(token)![1];
		if (token.startsWith('</')) {
			const index = stack.map(frame => frame.tag).lastIndexOf(tag);
			if (index >= 0) { stack.length = index; }
			continue;
		}
		if (!stack.length && (tag === 'script' || tag === 'style') && !token.endsWith('/>')) {
			const close = source.indexOf('</' + tag + '>', tokens.lastIndex);
			if (close < 0) { break; }
			if (tag === 'script') {
				scripts.push({ start: tokens.lastIndex, text: source.slice(tokens.lastIndex, close), setup: /\ssetup(?:\s|=|>)/.test(token) });
			}
			tokens.lastIndex = close + tag.length + 3;
			continue;
		}
		const locals = new Map<string, Span>();
		stack.push({ tag, locals });
		if (stack[0].tag === 'template') {
			const attrs = [...token.slice(tag.length + 1).matchAll(attributes)];
			for (const attr of attrs) {
				const value = attr[2] ?? attr[3] ?? attr[4];
				if (!value || attr[1] !== 'v-for') { continue; }
				const parts = /^(.*?)\s+(?:in|of)\s+([\s\S]+)$/.exec(value);
				if (!parts) { continue; }
				const start = match.index + tag.length + 1 + attr.index! + attr[0].lastIndexOf(value);
				expression(parts[2], start + value.length - parts[2].length);
				for (const name of parts[1].matchAll(identifier)) {
					locals.set(name[0], [start + name.index!, start + name.index! + name[0].length]);
				}
			}
			for (const attr of attrs) {
				const value = attr[2] ?? attr[3] ?? attr[4];
				if (value === undefined) {
					const shorthand = /^(?::|v-bind:)([\w$-]+)(?:\.[\w-]+)*$/u.exec(attr[1]);
					if (shorthand) {
						const name = shorthand[1];
						const start = match.index + tag.length + 1 + attr.index! + attr[1].indexOf(':') + 1;
						if (start <= offset && offset < start + name.length) {
							resolveName(name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()));
						}
					}
				} else if (value && /^(?:[:@]|v-)/.test(attr[1]) && attr[1] !== 'v-for') {
					expression(value, match.index + tag.length + 1 + attr.index! + attr[0].lastIndexOf(value));
				}
			}
		}
		if (token.endsWith('/>') || voidTag.test(tag)) { stack.pop(); }
	}
	if (local || !lookup) { return local; }
	for (const script of scripts) {
		const file = ts.createSourceFile('setup.ts', script.text, ts.ScriptTarget.Latest, true);
		const names: ts.Identifier[] = [];
		const props: ts.Identifier[] = [];
		function propTypeMembers(type: ts.TypeNode | undefined): readonly ts.TypeElement[] {
			if (!type) { return []; }
			if (ts.isTypeLiteralNode(type)) { return type.members; }
			if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) { return []; }
			const name = type.typeName.text;
			for (const stmt of file.statements) {
				if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === name) { return stmt.members; }
				if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === name && ts.isTypeLiteralNode(stmt.type)) {
					return stmt.type.members;
				}
			}
			return [];
		}
		function collectProps(expr: ts.Expression | undefined) {
			if (!expr || !ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression)) { return; }
			if (expr.expression.text === 'withDefaults') { collectProps(expr.arguments[0]); return; }
			if (expr.expression.text !== 'defineProps') { return; }
			const type = expr.typeArguments?.[0];
			const arg = expr.arguments[0];
			const members = arg && ts.isObjectLiteralExpression(arg) ? arg.properties : propTypeMembers(type);
			for (const member of members) {
				if (member.name && ts.isIdentifier(member.name)) { props.push(member.name); }
			}
		}
		function binding(node: ts.BindingName) {
			if (ts.isIdentifier(node)) { names.push(node); }
			else { for (const element of node.elements) { if (ts.isBindingElement(element)) { binding(element.name); } } }
		}
		for (const stmt of file.statements) {
			if (!script.setup) {
				if (!ts.isExportAssignment(stmt)) { continue; }
				const options = ts.isCallExpression(stmt.expression) ? stmt.expression.arguments[0] : stmt.expression;
				if (!options || !ts.isObjectLiteralExpression(options)) { continue; }
				for (const option of options.properties) {
					const key = option.name?.getText(file);
					if (ts.isPropertyAssignment(option) && ['methods', 'computed', 'props'].includes(key ?? '') && ts.isObjectLiteralExpression(option.initializer)) {
						for (const prop of option.initializer.properties) {
							if (prop.name && ts.isIdentifier(prop.name)) { names.push(prop.name); }
						}
					}
					if ((key === 'data' || key === 'setup') && ts.isMethodDeclaration(option) && option.body) {
						const locals = new Map<string, ts.Identifier>();
						for (const statement of option.body.statements) {
							if (ts.isVariableStatement(statement)) {
								for (const d of statement.declarationList.declarations) {
									if (ts.isIdentifier(d.name)) { locals.set(d.name.text, d.name); }
								}
							}
							if (ts.isReturnStatement(statement) && statement.expression && ts.isObjectLiteralExpression(statement.expression)) {
								for (const prop of statement.expression.properties) {
									if (prop.name && ts.isIdentifier(prop.name)) {
										names.push(ts.isShorthandPropertyAssignment(prop) ? locals.get(prop.name.text) ?? prop.name : prop.name);
									}
								}
							}
						}
					}
				}
				continue;
			}
			if (ts.isVariableStatement(stmt)) {
				for (const d of stmt.declarationList.declarations) { binding(d.name); collectProps(d.initializer); }
			}
			if (ts.isExpressionStatement(stmt)) { collectProps(stmt.expression); }
			if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) { names.push(stmt.name); }
			if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
				const clause = stmt.importClause;
				if (clause.name) { names.push(clause.name); }
				const imports = clause.namedBindings;
				if (imports && ts.isNamespaceImport(imports)) { names.push(imports.name); }
				else if (imports && ts.isNamedImports(imports)) { imports.elements.forEach(e => { if (!e.isTypeOnly) { names.push(e.name); } }); }
			}
		}
		const name = names.find(n => n.text === lookup) ?? props.find(n => n.text === lookup);
		if (name) { return [script.start + name.getStart(file), script.start + name.end]; }
	}
}
