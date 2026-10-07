import { existsSync, readFileSync } from 'node:fs';
import { matchesGlob, relative, resolve } from 'node:path';
import ts from 'typescript';

function coveragePatterns(path) {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const declarations = [];
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'coverage') declarations.push(node.initializer);
    ts.forEachChild(node, visit);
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
  const emitted = ts.transpileModule(readFileSync(path, 'utf8'), {
    fileName: path,
    // Transpile in module syntax so an otherwise empty NodeNext file does not
    // acquire a synthetic CommonJS __esModule assignment in this isolated call.
    compilerOptions: {
      ...options,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      declaration: false,
      sourceMap: false,
      inlineSourceMap: false,
    },
  }).outputText;
  const source = ts.createSourceFile(`${path}.js`, emitted, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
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
      const config = ts.getParsedCommandLineOfConfigFile(
        resolve(packageRoot, 'tsconfig.json'),
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
            throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
          },
        },
      );
      if (config.errors.length > 0) throw new Error(ts.formatDiagnostics(config.errors, ts.createCompilerHost(config.options)));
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
