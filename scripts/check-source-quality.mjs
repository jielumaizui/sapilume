import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { PRODUCTION_SOURCE_FILE_LINE_LIMIT, VALIDATION_SOURCE_FILE_LINE_LIMIT } from './source-quality-policy.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');
const thresholds = Object.freeze({
  fileBytes: 64 * 1024,
  fileLines: PRODUCTION_SOURCE_FILE_LINE_LIMIT,
  lineCharacters: 160,
  fileAstNodes: 15_000,
  functionsPerFile: 120,
  functionLines: 500,
  functionAstNodes: 5_000,
  functionCyclomaticComplexity: 200,
});
const validationThresholds = Object.freeze({
  ...thresholds,
  fileBytes: 128 * 1024,
  fileLines: VALIDATION_SOURCE_FILE_LINE_LIMIT,
  fileAstNodes: 30_000,
  functionsPerFile: 250,
  ignoreTestSuiteCallbacks: true,
});

const scriptSourceExtensions = new Set(['.js', '.mjs', '.ts', '.tsx']);
const nativeSourceExtensions = new Set(['.cc', '.h']);
const excludedSegments = new Set(['build', 'coverage', 'dist', 'node_modules', 'p2-adverse-mutations']);

export function normalizeRepoRelativePath(root, path, pathApi = { relative, sep }) {
  return pathApi.relative(root, path).split(pathApi.sep).join('/');
}

function isQualitySource(path, repoRelativePath) {
  const segments = repoRelativePath.split('/');
  if (segments.some((segment) => excludedSegments.has(segment))) return false;
  if (repoRelativePath.endsWith('.d.ts')) return false;
  if (/(?:-invariant-cases|-test-support)\.mjs$/.test(repoRelativePath)) return false;
  return scriptSourceExtensions.has(extname(path)) || nativeSourceExtensions.has(extname(path));
}

function isValidationSource(repoRelativePath) {
  return (
    repoRelativePath.startsWith('tests/') ||
    repoRelativePath.includes('/performance/') ||
    repoRelativePath.includes('/test-support/') ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(repoRelativePath) ||
    /vitest\..*config\.[cm]?[jt]s$/.test(repoRelativePath)
  );
}

function sourceFiles(directory, root) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (excludedSegments.has(entry.name) || entry.name.startsWith('.')) return [];
      return sourceFiles(path, root);
    }
    const repoRelativePath = normalizeRepoRelativePath(root, path);
    return isQualitySource(path, repoRelativePath) ? [{ path, repoRelativePath }] : [];
  });
}

function isFunction(node) {
  return (
    ts.isArrowFunction(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function isTestSuiteCallback(node) {
  const parent = node.parent;
  if (!ts.isCallExpression(parent) || !parent.arguments.includes(node)) return false;
  const callee = parent.expression;
  return (ts.isIdentifier(callee) && callee.text === 'describe') || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'describe');
}

function addsDecision(node) {
  return (
    ts.isCaseClause(node) ||
    ts.isCatchClause(node) ||
    ts.isConditionalExpression(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForStatement(node) ||
    ts.isIfStatement(node) ||
    ts.isWhileStatement(node) ||
    (ts.isBinaryExpression(node) &&
      [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind))
  );
}

function countTree(root) {
  let nodes = 0;
  let decisions = 1;
  const visit = (node) => {
    nodes += 1;
    if (addsDecision(node)) decisions += 1;
    ts.forEachChild(node, visit);
  };
  visit(root);
  return { nodes, decisions };
}

function floatingPromiseLines(sourceFile) {
  const promiseFunctions = new Set();
  const collect = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword)) {
      promiseFunctions.add(node.name.text);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
      node.initializer.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword)
    ) {
      promiseFunctions.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(sourceFile);
  const lines = [];
  const inspect = (node) => {
    if (ts.isExpressionStatement(node)) {
      const expression = node.expression;
      const knownAsyncCall = ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) && promiseFunctions.has(expression.expression.text);
      const explicitPromise =
        (ts.isNewExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === 'Promise') ||
        (ts.isCallExpression(expression) &&
          ts.isPropertyAccessExpression(expression.expression) &&
          ts.isIdentifier(expression.expression.expression) &&
          expression.expression.expression.text === 'Promise');
      if (knownAsyncCall || explicitPromise) {
        lines.push(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1);
      }
    }
    ts.forEachChild(node, inspect);
  };
  inspect(sourceFile);
  return lines;
}

export function analyzePhysicalSourceText(text, limits = thresholds) {
  const failures = [];
  const lines = text.split(/\r?\n/);
  const byteLength = Buffer.byteLength(text);
  if (byteLength > limits.fileBytes) failures.push(`bytes ${byteLength} > ${limits.fileBytes}`);
  if (lines.length > limits.fileLines) failures.push(`lines ${lines.length} > ${limits.fileLines}`);

  const longestLine = lines.reduce((longest, line, index) => (line.length > longest.characters ? { characters: line.length, line: index + 1 } : longest), {
    characters: 0,
    line: 0,
  });
  if (longestLine.characters > limits.lineCharacters) {
    failures.push(`line ${longestLine.line} characters ${longestLine.characters} > ${limits.lineCharacters}`);
  }
  return failures;
}

export function analyzeSourceText(path, text, limits = thresholds) {
  const failures = analyzePhysicalSourceText(text, limits);

  const scriptKind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : path.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind);
  for (const line of floatingPromiseLines(sourceFile)) failures.push(`floating promise expression at line ${line}`);
  const fileTree = countTree(sourceFile);
  if (fileTree.nodes > limits.fileAstNodes) failures.push(`AST nodes ${fileTree.nodes} > ${limits.fileAstNodes}`);

  let functionCount = 0;
  const visitFunctions = (node) => {
    if (isFunction(node)) {
      if (limits.ignoreTestSuiteCallbacks === true && isTestSuiteCallback(node)) {
        ts.forEachChild(node, visitFunctions);
        return;
      }
      functionCount += 1;
      const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      const end = sourceFile.getLineAndCharacterOfPosition(node.end).line + 1;
      const tree = countTree(node);
      const label = node.name?.getText(sourceFile) ?? `<anonymous@${start}>`;
      if (end - start + 1 > limits.functionLines) {
        failures.push(`function ${label} lines ${end - start + 1} > ${limits.functionLines}`);
      }
      if (tree.nodes > limits.functionAstNodes) {
        failures.push(`function ${label} AST nodes ${tree.nodes} > ${limits.functionAstNodes}`);
      }
      if (tree.decisions > limits.functionCyclomaticComplexity) {
        failures.push(`function ${label} cyclomatic complexity ${tree.decisions} > ${limits.functionCyclomaticComplexity}`);
      }
      return;
    }
    ts.forEachChild(node, visitFunctions);
  };
  visitFunctions(sourceFile);
  if (functionCount > limits.functionsPerFile) {
    failures.push(`functions ${functionCount} > ${limits.functionsPerFile}`);
  }
  return failures;
}

export function checkSourceQuality(root = repositoryRoot) {
  const failures = [];
  for (const sourceRoot of ['apps', 'packages', 'scripts', 'tests'].map((path) => join(root, path))) {
    if (!existsSync(sourceRoot) || !statSync(sourceRoot).isDirectory()) continue;
    for (const { path, repoRelativePath } of sourceFiles(sourceRoot, root)) {
      const limits = isValidationSource(repoRelativePath) ? validationThresholds : thresholds;
      const text = readFileSync(path, 'utf8');
      const pathFailures = nativeSourceExtensions.has(extname(path)) ? analyzePhysicalSourceText(text, limits) : analyzeSourceText(path, text, limits);
      for (const failure of pathFailures) {
        failures.push(`${repoRelativePath}: ${failure}`);
      }
    }
  }
  return failures;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const failures = checkSourceQuality();
  if (failures.length > 0) {
    console.error(`SAPILUME_SOURCE_QUALITY_V1 failed (${failures.length})`);
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log(`SAPILUME_SOURCE_QUALITY_V1 passed ${JSON.stringify({ production: thresholds, validation: validationThresholds })}`);
}
