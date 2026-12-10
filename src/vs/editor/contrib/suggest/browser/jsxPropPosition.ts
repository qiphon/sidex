import ts from 'typescript';

export function isJsxPropPosition(source: string, offset: number): boolean {
	if (source[offset - 1] !== ' ' || source.lastIndexOf('<', offset) < 0) { return false; }
	// Complete an unfinished opening tag at EOF without changing the syntax
	// around the cursor (which might be inside a valid attribute expression).
	const file = ts.createSourceFile('input.tsx', source + '/>', ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
	function visit(node: ts.Node): boolean | undefined {
		if (offset < node.pos || offset > node.end) { return undefined; }
		if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && offset > node.tagName.end) {
			const close = node.getChildren(file).find(child => child.kind === ts.SyntaxKind.SlashToken || child.kind === ts.SyntaxKind.GreaterThanToken);
			if (close && offset <= close.getStart(file) &&
				!node.attributes.properties.some(prop => prop.getStart(file) < offset && offset <= prop.end) &&
				!source.slice(node.tagName.end, offset).trimEnd().endsWith('=')) {
				return true;
			}
		}
		return ts.forEachChild(node, visit);
	}
	return visit(file) === true;
}
