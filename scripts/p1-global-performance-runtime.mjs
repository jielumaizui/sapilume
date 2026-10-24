import { parseSource } from './typescript-syntax.mjs';
import * as ts from 'typescript/unstable/ast';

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
