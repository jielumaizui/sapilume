import { parseSource } from './typescript-syntax.mjs';
import * as ts from 'typescript/unstable/ast';

function named(node, name) {
  return node !== undefined && ts.isIdentifier(node) && node.text === name;
}

function awaitedCleanup(statement, name, argument) {
  const single = statement && ts.isBlock(statement) ? (statement.statements.length === 1 ? statement.statements[0] : undefined) : statement;
  if (!single || !ts.isExpressionStatement(single) || !ts.isAwaitExpression(single.expression)) return false;
  const call = single.expression.expression;
  return (
    ts.isCallExpression(call) &&
    named(call.expression, name) &&
    call.arguments.length === 1 &&
    (argument === true ? call.arguments[0].kind === ts.SyntaxKind.TrueKeyword : named(call.arguments[0], argument))
  );
}

function memberCall(node, owner, method, argumentCount) {
  return (
    node !== undefined &&
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    named(node.expression.expression, owner) &&
    named(node.expression.name, method) &&
    node.arguments.length === argumentCount
  );
}

function settlesAbortedBind(statements) {
  if (statements.length !== 4 || !ts.isExpressionStatement(statements[0]) || !ts.isExpressionStatement(statements[1])) return false;
  if (!memberCall(statements[0].expression, 'startupAbort', 'abort', 0)) return false;
  const awaited = statements[1].expression;
  if (!ts.isAwaitExpression(awaited) || !memberCall(awaited.expression, 'bindMs', 'catch', 1)) return false;
  const rejection = awaited.expression.arguments[0];
  return ts.isArrowFunction(rejection) && rejection.parameters.length === 0 && named(rejection.body, 'undefined');
}

// Inspect executable branches in the startup owner's catch, independent of
// source spacing. A nearby comment, dead branch or another catch is not cleanup.
export function performanceStartupCleanup(text) {
  const { source, diagnostics } = parseSource('read-model-performance-runtime.ts', text);
  if (diagnostics.length > 0) return false;
  const owners = source.statements.filter((statement) => ts.isFunctionDeclaration(statement) && named(statement.name, 'startIsolatedCore'));
  if (owners.length !== 1 || !owners[0].body) return false;
  if (!owners[0].body.statements.slice(0, -1).every((statement) => ts.isVariableStatement(statement) || ts.isExpressionStatement(statement))) return false;
  const startup = owners[0].body.statements.at(-1);
  if (!startup || !ts.isTryStatement(startup) || startup.finallyBlock || startup.tryBlock.statements.length !== 1) return false;
  const returned = startup.tryBlock.statements[0];
  if (!ts.isReturnStatement(returned) || !returned.expression || !ts.isAwaitExpression(returned.expression)) return false;
  const finish = returned.expression.expression;
  if (!ts.isCallExpression(finish) || !named(finish.expression, 'finishIsolatedCoreStartup') || !named(finish.arguments[0], 'child')) return false;
  const pending = [owners[0].body];
  while (pending.length > 0) {
    const node = pending.pop();
    if (ts.isCallExpression(node) && named(node.expression, 'finishIsolatedCoreStartup') && node !== finish) return false;
    node.forEachChild((child) => {
      pending.push(child);
    });
  }
  const handler = startup.catchClause;
  if (!handler || !named(handler.variableDeclaration?.name, 'error')) return false;
  const statements = handler.block.statements;
  if (!settlesAbortedBind(statements)) return false;
  const rethrow = statements.at(-1);
  const cleanup = statements.at(-2);
  if (!rethrow || !ts.isThrowStatement(rethrow) || !named(rethrow.expression, 'error')) return false;
  if (!cleanup || !ts.isTryStatement(cleanup) || cleanup.tryBlock.statements.length !== 1) return false;
  const branch = cleanup.tryBlock.statements[0];
  if (!ts.isIfStatement(branch) || !ts.isBinaryExpression(branch.expression)) return false;
  const guard = branch.expression;
  return (
    guard.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    named(guard.left, 'closeWindowsChild') &&
    named(guard.right, 'undefined') &&
    awaitedCleanup(branch.thenStatement, 'terminateFailedStartup', 'child') &&
    awaitedCleanup(branch.elseStatement, 'closeWindowsChild', true)
  );
}

function sameKeys(actual, expected) {
  const keys = [...actual];
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

// Focused tests use source aliases; performance must keep the built production
// module graph. Check the effective exported configuration, not nearby tokens.
export function performanceRuntimeConfig(files) {
  const path = 'apps/core/vitest.performance.config.ts';
  const present = Object.keys(files).some((entry) => entry.startsWith('apps/core/performance/') && /\.test\.ts$/.test(entry));
  if (!present && files[path] === undefined) return true;
  if (files[path] === undefined) return false;
  const { source, diagnostics } = parseSource(path, files[path]);
  if (diagnostics.length > 0 || source.statements.length !== 3) return false;
  const imported = new Map();
  for (const statement of source.statements.slice(0, 2)) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return false;
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    if (clause?.isTypeOnly || clause?.name || !bindings || !ts.isNamedImports(bindings) || bindings.elements.length !== 1) return false;
    const element = bindings.elements[0];
    if (element.isTypeOnly || element.propertyName || imported.has(element.name.text)) return false;
    imported.set(element.name.text, statement.moduleSpecifier.text);
  }
  if (imported.get('defineConfig') !== 'vitest/config' || imported.get('workspaceTestCache') !== '../../vitest.workspace-cache.js') return false;
  const assignment = source.statements[2];
  if (!ts.isExportAssignment(assignment) || assignment.isExportEquals) return false;
  const call = assignment.expression;
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== 'defineConfig' || call.arguments.length !== 1) return false;
  const config = call.arguments[0];
  if (!ts.isObjectLiteralExpression(config) || config.properties.length !== 2) return false;
  const spread = config.properties[0];
  if (!ts.isSpreadAssignment(spread) || !ts.isCallExpression(spread.expression)) return false;
  const cache = spread.expression;
  if (!ts.isIdentifier(cache.expression) || cache.expression.text !== 'workspaceTestCache' || cache.arguments.length !== 1) return false;
  const url = cache.arguments[0];
  if (!ts.isPropertyAccessExpression(url) || url.name.text !== 'url' || url.expression.kind !== ts.SyntaxKind.MetaProperty) return false;
  if (url.expression.keywordToken !== ts.SyntaxKind.ImportKeyword || url.expression.name.text !== 'meta') return false;
  const objectProperties = (node) => {
    if (!node || !ts.isObjectLiteralExpression(node)) return null;
    const properties = new Map();
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) return null;
      if (properties.has(property.name.text)) return null;
      properties.set(property.name.text, property.initializer);
    }
    return properties;
  };
  const testProperty = config.properties[1];
  if (
    !ts.isPropertyAssignment(testProperty) ||
    !(ts.isIdentifier(testProperty.name) || ts.isStringLiteral(testProperty.name)) ||
    testProperty.name.text !== 'test'
  )
    return false;
  const test = objectProperties(testProperty.initializer);
  const keys = ['environment', 'server', 'reporters', 'include', 'setupFiles', 'fileParallelism', 'maxWorkers'];
  if (!test || !sameKeys(test.keys(), keys)) return false;
  const string = (node, expected) => node !== undefined && ts.isStringLiteral(node) && node.text === expected;
  const singleString = (node, expected) =>
    node !== undefined && ts.isArrayLiteralExpression(node) && node.elements.length === 1 && string(node.elements[0], expected);
  if (!string(test.get('environment'), 'node') || !singleString(test.get('include'), 'performance/**/*.test.ts')) return false;
  if (!singleString(test.get('reporters'), 'default') || !singleString(test.get('setupFiles'), './performance/loopback-localhost-lookup.ts')) return false;
  if (
    test.get('fileParallelism')?.kind !== ts.SyntaxKind.FalseKeyword ||
    test.get('maxWorkers')?.kind !== ts.SyntaxKind.NumericLiteral ||
    test.get('maxWorkers').text !== '1'
  )
    return false;
  const server = objectProperties(test.get('server'));
  const deps = objectProperties(server?.get('deps'));
  if (!server || !sameKeys(server.keys(), ['deps']) || !deps || !sameKeys(deps.keys(), ['external'])) return false;
  const external = deps.get('external');
  if (!ts.isArrayLiteralExpression(external) || external.elements.length !== 1) return false;
  const pattern = external.elements[0];
  return pattern.kind === ts.SyntaxKind.RegularExpressionLiteral && pattern.text === /[/\\](?:apps|packages)[/\\][^/\\]+[/\\]dist[/\\]/.toString();
}

// Bind the browser consumer to the current lifetime owner and its original
// Core starter. The retired direct-call spelling is not an alternate path.
export function performanceBrowserCoreScope(browserText, runtimeText) {
  const browser = parseSource('p1-global-web.spec.ts', browserText);
  const runtime = parseSource('read-model-performance-runtime.ts', runtimeText);
  if (browser.diagnostics.length > 0 || runtime.diagnostics.length > 0) return false;
  const nodes = (root) => {
    const found = [];
    const visit = (node, parent) => {
      found.push({ node, parent });
      node.forEachChild((child) => visit(child, node));
    };
    visit(root, undefined);
    return found;
  };
  const imports = browser.source.statements.filter(
    (node) =>
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === '../../apps/core/performance/read-model-performance-runtime.js',
  );
  if (imports.length !== 1 || imports[0].importClause?.isTypeOnly) return false;
  const bindings = imports[0].importClause?.namedBindings;
  if (
    !bindings ||
    !ts.isNamedImports(bindings) ||
    !bindings.elements.some((element) => !element.isTypeOnly && !element.propertyName && named(element.name, 'IsolatedCoreScope'))
  )
    return false;
  const createsScope = (node) => node !== undefined && ts.isNewExpression(node) && named(node.expression, 'IsolatedCoreScope') && node.arguments?.length === 0;
  const browserNodes = nodes(browser.source);
  const declarations = browserNodes.filter(({ node }) => ts.isVariableDeclaration(node) && named(node.name, 'sampleCores'));
  if (declarations.length !== 1 || !createsScope(declarations[0].node.initializer)) return false;
  const assignments = browserNodes.filter(({ node }) => ts.isBinaryExpression(node) && named(node.left, 'sampleCores'));
  if (!assignments.every(({ node }) => node.operatorToken.kind === ts.SyntaxKind.EqualsToken && createsScope(node.right))) return false;
  const constructions = browserNodes.filter(({ node }) => ts.isNewExpression(node) && named(node.expression, 'IsolatedCoreScope'));
  if (constructions.length !== declarations.length + assignments.length || !constructions.every(({ node }) => createsScope(node))) return false;
  const calls = (method) =>
    browserNodes.filter(
      ({ node }) =>
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        named(node.expression.expression, 'sampleCores') &&
        named(node.expression.name, method),
    );
  const starts = calls('start');
  const closes = calls('close');
  const drains = calls('drain');
  if (starts.length === 0 || closes.length !== starts.length || drains.length !== 1) return false;
  for (const [entries, argumentsCount] of [
    [starts, 1],
    [closes, 1],
    [drains, 0],
  ]) {
    if (!entries.every(({ node, parent }) => node.arguments.length === argumentsCount && parent && ts.isAwaitExpression(parent))) return false;
  }
  const scopes = runtime.source.statements.filter((node) => ts.isClassDeclaration(node) && named(node.name, 'IsolatedCoreScope'));
  if (scopes.length !== 1) return false;
  const constructors = scopes[0].members.filter(ts.isConstructorDeclaration);
  if (constructors.length !== 1 || constructors[0].parameters.length !== 1) return false;
  const starter = constructors[0].parameters[0];
  if (!named(starter.name, 'startCore') || !named(starter.initializer, 'startIsolatedCore')) return false;
  const methods = scopes[0].members.filter((node) => ts.isMethodDeclaration(node) && named(node.name, 'start'));
  if (methods.length !== 1 || !methods[0].body) return false;
  const methodNodes = nodes(methods[0].body);
  const startsCore = methodNodes.filter(({ node }) => ts.isVariableDeclaration(node) && named(node.name, 'starting'));
  if (startsCore.length !== 1) return false;
  const call = startsCore[0].node.initializer;
  if (
    !call ||
    !ts.isCallExpression(call) ||
    !ts.isPropertyAccessExpression(call.expression) ||
    call.expression.expression.kind !== ts.SyntaxKind.ThisKeyword ||
    !named(call.expression.name, 'startCore') ||
    call.arguments.length !== 1 ||
    !named(call.arguments[0], 'dataDir')
  )
    return false;
  return methodNodes.some(({ node }) => ts.isAwaitExpression(node) && named(node.expression, 'starting'));
}
