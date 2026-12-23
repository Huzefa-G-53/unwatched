import ts from 'typescript';

export type EvidenceKind = 'usage' | 'reference' | 'assertion' | 'tooling' | 'configuration';
export interface EvidenceSpan { kind: EvidenceKind; start: number; end: number; anchor: number; line: number }

export function parseSource(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}

// The checker only binds the supplied file. It cannot read config, dependencies or even lib files.
export function localChecker(file: ts.SourceFile): ts.TypeChecker {
  const options = { noResolve: true, noLib: true, allowJs: true, target: ts.ScriptTarget.Latest };
  const host: ts.CompilerHost = {
    getSourceFile: (name) => name === file.fileName ? file : undefined,
    fileExists: (name) => name === file.fileName, readFile: () => undefined, writeFile: () => undefined,
    getDefaultLibFileName: () => '', getCurrentDirectory: () => '', getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
  };
  return ts.createProgram([file.fileName], options, host).getTypeChecker();
}

export function* nodes(root: ts.Node): IterableIterator<ts.Node> {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    const children: ts.Node[] = [];
    node.forEachChild((child) => { children.push(child); });
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
}

function moduleExpression(node: ts.Node): ts.Expression | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1))) return node.arguments[0];
  return undefined;
}

export function moduleText(node: ts.Node): string | undefined {
  const expression = moduleExpression(node);
  return expression && ts.isStringLiteralLike(expression) ? expression.text : undefined;
}

function* bindings(name: ts.BindingName | undefined): Iterable<ts.Identifier> {
  if (!name) return;
  if (ts.isIdentifier(name)) yield name;
  else for (const element of name.elements) if (ts.isBindingElement(element)) yield* bindings(element.name);
}

function* importedNames(node: ts.Node): Iterable<ts.Identifier> {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause || clause.isTypeOnly) return;
    if (clause.name) yield clause.name;
    const named = clause.namedBindings;
    if (named && ts.isNamespaceImport(named)) yield named.name;
    else if (named) for (const element of named.elements) if (!element.isTypeOnly) yield element.name;
  } else if (ts.isExternalModuleReference(node) && ts.isImportEqualsDeclaration(node.parent) && !node.parent.isTypeOnly) {
    yield node.parent.name;
  }
}

function expressionRoot(node: ts.Node): ts.Node {
  let value = node;
  while (value.parent && ((ts.isPropertyAccessExpression(value.parent) || ts.isElementAccessExpression(value.parent) ||
    ts.isCallExpression(value.parent) || ts.isNewExpression(value.parent) || ts.isAwaitExpression(value.parent) ||
    ts.isNonNullExpression(value.parent) || ts.isParenthesizedExpression(value.parent) || ts.isAsExpression(value.parent)) &&
    value.parent.expression === value)) value = value.parent;
  return value;
}

export function evidenceSpan(file: ts.SourceFile, node: ts.Node, kind: EvidenceKind, limit: number): EvidenceSpan {
  const anchor = node.getStart(file);
  let context = expressionRoot(node);
  for (let parent: ts.Node | undefined = context.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
    if (parent.end - parent.getStart(file) > limit) break;
    if (ts.isStatement(parent) || ts.isFunctionLike(parent) || ts.isPropertyAssignment(parent)) context = parent;
  }
  return { kind, anchor, start: context.getStart(file), end: context.end,
    line: file.getLineAndCharacterOfPosition(anchor).line + 1 };
}

function identifierSymbol(node: ts.Identifier, checker: ts.TypeChecker): ts.Symbol | undefined {
  return ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
}

export function dependencyUsage(file: ts.SourceFile, packageName: string, limit: number) {
  const references = [...nodes(file)].filter((node) => {
    const specifier = moduleText(node);
    return specifier === packageName || specifier?.startsWith(`${packageName}/`);
  });
  if (!references.length) return { references: 0, usages: 0, spans: [] };
  const checker = localChecker(file);
  const related = new Set<ts.Symbol>();
  const declared = new Set<ts.Identifier>();
  const spans: EvidenceSpan[] = [];
  let usages = 0;
  const addBindings = (names: Iterable<ts.Identifier>) => {
    for (const name of names) {
      declared.add(name);
      const symbol = checker.getSymbolAtLocation(name);
      if (symbol) related.add(symbol);
    }
  };
  const linkedConfig = new Set<ts.VariableDeclaration>();
  const addConfiguration = (expression: ts.Node) => {
    const call = ts.isCallExpression(expression) || ts.isNewExpression(expression) ? expression :
      ts.isCallExpression(expression.parent) || ts.isNewExpression(expression.parent) ? expression.parent : undefined;
    for (const argument of call?.arguments ?? []) {
      if (!ts.isIdentifier(argument)) continue;
      const declaration = checker.getSymbolAtLocation(argument)?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer &&
        (ts.isObjectLiteralExpression(declaration.initializer) || ts.isArrayLiteralExpression(declaration.initializer))) linkedConfig.add(declaration);
    }
  };
  let validReferences = 0;
  for (const node of references) {
    // The JS checker may synthesize a CommonJS `require` symbol. Only a local declaration shadows it.
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && checker.getSymbolAtLocation(node.expression)?.declarations
      ?.some(declaration => declaration !== file && declaration.getSourceFile() === file)) continue;
    validReferences++;
    addBindings(importedNames(node));
    const expression = expressionRoot(node);
    if (ts.isVariableDeclaration(expression.parent) && expression.parent.initializer === expression) addBindings(bindings(expression.parent.name));
    const directCall = expression !== node && (ts.isCallExpression(expression) || ts.isNewExpression(expression) ||
      ts.isCallExpression(expression.parent) || ts.isReturnStatement(expression.parent));
    if (directCall) { usages++; addConfiguration(expression); }
    const span = evidenceSpan(file, node, directCall ? 'usage' : 'reference', limit);
    // Reference excerpts are lightweight and include a trailing comment only within the bounded line.
    if (!directCall) {
      const newline = file.text.indexOf('\n', span.end);
      span.end = Math.min(newline < 0 ? file.text.length : newline, span.end + limit);
    }
    spans.push(span);
  }
  // Propagate aliases and derived instances in lexical order, without following inter-file imports.
  for (const node of nodes(file)) {
    if (!ts.isIdentifier(node) || declared.has(node) || !related.has(identifierSymbol(node, checker)!)) continue;
    const expression = expressionRoot(node);
    if (ts.isVariableDeclaration(expression.parent) && expression.parent.initializer === expression) addBindings(bindings(expression.parent.name));
    if (expression === node && !ts.isCallExpression(node.parent) && !ts.isNewExpression(node.parent) &&
      !ts.isReturnStatement(node.parent) && !ts.isPropertyAssignment(node.parent) && !ts.isShorthandPropertyAssignment(node.parent)) continue;
    usages++;
    addConfiguration(expression);
    spans.push(evidenceSpan(file, node, 'usage', limit));
  }
  for (const declaration of linkedConfig) spans.push(evidenceSpan(file, declaration, 'configuration', limit));
  return { references: validReferences, usages, spans };
}

export function assertionCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const expression = node.expression;
  if (ts.isIdentifier(expression)) return /^(?:assert|assertEquals|assertEqual|assertThrows|expect)$/.test(expression.text);
  if (!ts.isPropertyAccessExpression(expression)) return false;
  if (ts.isIdentifier(expression.expression)) return /^(?:assert|strictAssert)$/.test(expression.expression.text);
  return /^(?:to[A-Z]\w*|resolves|rejects)$/.test(expression.name.text);
}

export function testEvidence(file: ts.SourceFile, limit: number) {
  const imports = new Set<string>();
  const assertions: EvidenceSpan[] = [];
  for (const node of nodes(file)) {
    const name = moduleText(node);
    if (name?.startsWith('.')) imports.add(name);
    if (assertionCall(node)) assertions.push(evidenceSpan(file, node, 'assertion', limit));
  }
  return { imports, assertions };
}

export function excerpt(source: string, span: EvidenceSpan, limit: number): string {
  const start = span.end - span.start <= limit ? span.start : Math.max(span.start, span.anchor - Math.floor(limit / 5));
  return source.slice(start, Math.min(span.end, start + limit)).trim();
}

export function compatibleTestImport(path: string, specifier: string, affected: ReadonlySet<string>): boolean {
  const parts = path.split('/').slice(0, -1);
  for (const part of specifier.split('/')) {
    if (part === '..') { if (!parts.length) return false; parts.pop(); }
    else if (part && part !== '.') parts.push(part);
  }
  const resolved = parts.join('/');
  const base = resolved.replace(/\.[cm]?jsx?$/i, '');
  return affected.has(resolved) || ['ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs']
    .some((ext) => affected.has(`${base}.${ext}`) || affected.has(`${resolved}/index.${ext}`));
}
