import { transformSync } from 'esbuild';
import { parseCompilerConfig, parseSource } from './typescript-syntax.mjs';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { matchesGlob, relative, resolve } from 'node:path';
import * as ts from 'typescript/unstable/ast';

export function coverageWorkspaceAreas(root) {
  const areas = new Set();
  for (const directory of ['apps', 'packages']) {
    const parent = resolve(root, directory);
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = resolve(parent, entry.name, 'package.json');
      if (!existsSync(manifest)) continue;
      if (typeof JSON.parse(readFileSync(manifest, 'utf8')).scripts?.build !== 'string') continue;
      if (areas.has(entry.name)) throw new Error(`ambiguous production coverage workspace: ${entry.name}`);
      areas.add(entry.name);
    }
  }
  return [...areas].sort();
}

function coveragePatterns(path) {
  const source = parseSource(path, readFileSync(path, 'utf8')).source;
  const declarations = [];
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'coverage') declarations.push(node.initializer);
    node.forEachChild(visit);
  };
  visit(source);
  if (declarations.length !== 1 || !ts.isObjectLiteralExpression(declarations[0])) {
    throw new Error(`coverage inventory requires one explicit coverage owner: ${path}`);
  }
  const patterns = {};
  for (const name of ['include', 'exclude']) {
    const property = declarations[0].properties.find((entry) => ts.isPropertyAssignment(entry) && entry.name.getText(source) === name);
    if (!property || !ts.isArrayLiteralExpression(property.initializer) || property.initializer.elements.some((entry) => !ts.isStringLiteral(entry))) {
      throw new Error(`coverage inventory requires explicit ${name} patterns: ${path}`);
    }
    patterns[name] = property.initializer.elements.map((entry) => entry.text);
  }
  return patterns;
}

function hasRuntimeCode(path, options) {
  if (path.endsWith('.d.ts')) return false;
  const emitted = transformSync(readFileSync(path, 'utf8'), {
    loader: path.endsWith('.tsx') ? 'tsx' : 'ts',
    format: 'esm',
    target: 'es2022',
    tsconfigRaw: { compilerOptions: options },
  }).code;
  const source = parseSource(`${path}.js`, emitted).source;
  return source.statements.some(
    (statement) =>
      !(
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier === undefined &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.length === 0
      ),
  );
}

// Read the existing build and coverage owners; do not maintain another list of
// production files or silently accept dynamic configuration that we cannot audit.
export function coverageProductionInventory(root, areas) {
  const runtime = new Set();
  const typeOnly = new Set();
  const failures = [];
  for (const area of areas) {
    const packageRoot = ['apps', 'packages'].map((directory) => resolve(root, directory, area)).find((path) => existsSync(resolve(path, 'tsconfig.json')));
    if (!packageRoot) {
      failures.push(`missing production configuration: ${area}`);
      continue;
    }
    try {
      const config = parseCompilerConfig(resolve(packageRoot, 'tsconfig.json'));
      const patterns = coveragePatterns(resolve(packageRoot, 'vitest.config.ts'));
      for (const path of config.fileNames) {
        const local = relative(packageRoot, path).replaceAll('\\', '/');
        if (!local.startsWith('src/')) continue;
        const canonical = relative(root, path).replaceAll('\\', '/');
        if (!hasRuntimeCode(path, config.options)) {
          typeOnly.add(canonical);
          continue;
        }
        if (patterns.exclude.some((pattern) => matchesGlob(local, pattern))) continue;
        runtime.add(canonical);
        if (!patterns.include.some((pattern) => matchesGlob(local, pattern))) failures.push(`production file outside coverage include: ${canonical}`);
      }
    } catch (error) {
      failures.push(`invalid production coverage configuration for ${area}: ${error.message}`);
    }
  }
  return { runtime: [...runtime].sort(), typeOnly: [...typeOnly].sort(), failures };
}
