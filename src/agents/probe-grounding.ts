import ts from 'typescript';
import { compatibleTestImport, localChecker, moduleText, nodes, parseSource } from './application-usage.js';

const assertMethods = /^(?:equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notStrictEqual|notDeepEqual|notDeepStrictEqual|match|doesNotMatch|throws|rejects)$/;
const matchers = /^(?:toBe|toEqual|toStrictEqual|toMatch|toMatchObject|toContain|toContainEqual|toHaveLength|toHaveProperty|toThrow|toBeGreaterThan|toBeGreaterThanOrEqual|toBeLessThan|toBeLessThanOrEqual)$/;

function isApplicationModule(node: ts.Node, path: string, files: ReadonlySet<string>): boolean {
  const module = moduleText(node);
  return Boolean(module?.startsWith('.') && compatibleTestImport(path, module, files));
}

function names(name: ts.BindingName): ts.Identifier[] {
  return ts.isIdentifier(name) ? [name] : name.elements.flatMap(element => ts.isBindingElement(element) ? names(element.name) : []);
}

function assertionActual(node: ts.CallExpression, isAssert: (id: ts.Identifier) => boolean,
  isExpect: (id: ts.Identifier) => boolean): ts.Expression | undefined {
  if (!ts.isPropertyAccessExpression(node.expression)) return undefined;
  const { expression, name } = node.expression;
  if (ts.isIdentifier(expression) && isAssert(expression) && assertMethods.test(name.text)) {
    // `assert.equal(x, x)` never observes a result against an independent expectation.
    return node.arguments[0]?.getText() === node.arguments[1]?.getText() ? undefined : node.arguments[0];
  }
  if (!matchers.test(name.text)) return undefined;
  let root: ts.Expression = expression;
  while (ts.isPropertyAccessExpression(root) && /^(?:not|resolves|rejects)$/.test(root.name.text)) root = root.expression;
  if (ts.isCallExpression(root) && ts.isIdentifier(root.expression) && isExpect(root.expression)) {
    return root.arguments[0]?.getText() === node.arguments[0]?.getText() ? undefined : root.arguments[0];
  }
  return undefined;
}

/** Conservative preflight for generated probes, not a sandbox or proof of behavioral coverage. */
export function hasGroundedProbe(code: string, path: string, caseNames: readonly string[], applicationFiles: ReadonlySet<string>): boolean {
  const file = parseSource(path, code);
  const checker = localChecker(file);
  const imported = new Set<ts.Symbol>();
  const observed = new Set<ts.Symbol>();
  const assertBindings = new Set<ts.Symbol>();
  const expectBindings = new Set<ts.Symbol>();
  const httpDrivers = new Set<ts.Symbol>();
  const bind = (identifiers: ts.Identifier[], into: Set<ts.Symbol>) => {
    for (const identifier of identifiers) {
      const symbol = checker.getSymbolAtLocation(identifier);
      if (symbol) into.add(symbol);
    }
  };
  const references = (value: ts.Node, symbols: ReadonlySet<ts.Symbol>): boolean => {
    if (ts.isTypeOfExpression(value) || ts.isTypeNode(value)) return false;
    if (ts.isIdentifier(value)) return symbols.has(checker.getSymbolAtLocation(value)!);
    return Boolean(value.forEachChild(child => references(child, symbols) || undefined));
  };
  const rootedIn = (value: ts.Expression, symbols: ReadonlySet<ts.Symbol>): boolean => {
    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value) || ts.isParenthesizedExpression(value)) {
      return rootedIn(value.expression, symbols);
    }
    return ts.isIdentifier(value) && symbols.has(checker.getSymbolAtLocation(value)!);
  };
  const executesApplication = (value: ts.Node): boolean => {
    if (ts.isTypeOfExpression(value) || ts.isTypeNode(value)) return false;
    if (ts.isCallExpression(value) || ts.isNewExpression(value)) {
      // A bare app object passed to an arbitrary function is not evidence that it was used.
      if (rootedIn(value.expression, imported) || executesApplication(value.expression)) return true;
      if (rootedIn(value.expression, httpDrivers)) return Boolean(value.arguments?.some(argument => references(argument, imported)));
      return false;
    }
    if (ts.isIdentifier(value)) return observed.has(checker.getSymbolAtLocation(value)!);
    // In a sequence or assignment only its resulting value can support a comparison.
    if (ts.isBinaryExpression(value) && (value.operatorToken.kind === ts.SyntaxKind.CommaToken ||
        value.operatorToken.kind === ts.SyntaxKind.EqualsToken)) return executesApplication(value.right);
    return Boolean(value.forEachChild(child => executesApplication(child) || undefined));
  };

  for (const node of nodes(file)) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (!clause || clause.isTypeOnly) continue;
      const specifier = moduleText(node);
      const named = clause.namedBindings;
      if (isApplicationModule(node, path, applicationFiles)) {
        if (clause.name) bind([clause.name], imported);
        if (named) bind(ts.isNamespaceImport(named) ? [named.name] : named.elements.filter(item => !item.isTypeOnly).map(item => item.name), imported);
      }
      if (specifier && /^(?:node:)?assert(?:\/strict)?$/.test(specifier)) {
        if (clause.name) bind([clause.name], assertBindings);
        if (named && ts.isNamespaceImport(named)) bind([named.name], assertBindings);
      }
      if (specifier === 'supertest' && clause.name) bind([clause.name], httpDrivers);
      if (['vitest', '@jest/globals', 'expect'].includes(specifier ?? '')) {
        if (clause.name && specifier === 'expect') bind([clause.name], expectBindings);
        if (named && ts.isNamedImports(named)) bind(named.elements.filter(item => (item.propertyName ?? item.name).text === 'expect').map(item => item.name), expectBindings);
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      let value = node.initializer;
      while (ts.isAwaitExpression(value) || ts.isPropertyAccessExpression(value) || ts.isParenthesizedExpression(value)) value = value.expression;
      const specifier = moduleText(value);
      if (isApplicationModule(value, path, applicationFiles)) bind(names(node.name), imported);
      else if (specifier && /^(?:node:)?assert(?:\/strict)?$/.test(specifier) && ts.isIdentifier(node.name)) bind([node.name], assertBindings);
      else if (specifier === 'supertest' && ts.isIdentifier(node.name)) bind([node.name], httpDrivers);
      else if (executesApplication(node.initializer)) bind(names(node.name), observed);
      else if ((ts.isIdentifier(value) || ts.isPropertyAccessExpression(node.initializer)) && references(value, imported)) bind(names(node.name), imported);
    }
  }
  const asserted = new Set<string>();
  for (const node of nodes(file)) {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || !/^(?:test|it)$/.test(node.expression.text)) continue;
    const [title, callback] = node.arguments;
    if (!title || !ts.isStringLiteralLike(title) || !callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) continue;
    for (const part of nodes(callback.body)) {
      if (!ts.isCallExpression(part)) continue;
      const actual = assertionActual(part, id => assertBindings.has(checker.getSymbolAtLocation(id)!),
        id => expectBindings.has(checker.getSymbolAtLocation(id)!) || (id.text === 'expect' && !checker.getSymbolAtLocation(id)));
      if (actual && executesApplication(actual)) asserted.add(title.text);
    }
  }
  return caseNames.every(name => asserted.has(name));
}
