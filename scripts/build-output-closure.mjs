import { parseSource } from './typescript-syntax.mjs';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript/unstable/ast';

const moduleExtensions = new Set(['.cjs', '.css', '.html', '.js', '.json', '.mjs']);

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function repoRelative(root, path) {
  return relative(root, path).split(sep).join('/');
}

function regularOutput(root, path) {
  const absolute = resolve(path);
  const relativePath = relative(root, absolute);
  if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error(`BUILD_RECEIPT_OUTPUT_OUTSIDE_ROOT: ${path}`);
  }
  const metadata = lstatSync(absolute);
  const real = realpathSync(absolute);
  const realRelative = relative(root, real);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    realRelative === '' ||
    realRelative === '..' ||
    realRelative.startsWith(`..${sep}`) ||
    isAbsolute(realRelative)
  ) {
    throw new Error(`BUILD_RECEIPT_OUTPUT_INVALID: ${repoRelative(root, absolute)}`);
  }
  const bytes = readFileSync(absolute);
  return { path: repoRelative(root, absolute), bytes: metadata.size, sha256: digest(bytes) };
}

function workspacePackages(root) {
  const packages = new Map();
  for (const parent of ['apps', 'packages']) {
    const parentPath = join(root, parent);
    if (!existsSync(parentPath)) continue;
    for (const entry of readdirSync(parentPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const packagePath = join(parentPath, entry.name, 'package.json');
      if (!existsSync(packagePath)) continue;
      const descriptor = JSON.parse(readFileSync(packagePath, 'utf8'));
      if (typeof descriptor.name === 'string') packages.set(descriptor.name, { root: dirname(packagePath), exports: descriptor.exports });
    }
  }
  return packages;
}

function exportedRuntimeTarget(value) {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object') return null;
  return exportedRuntimeTarget(value.import ?? value.default ?? null);
}

function workspaceReference(specifier, packages) {
  const segments = specifier.split('/');
  const packageName = specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
  const descriptor = packages.get(packageName);
  if (descriptor === undefined) return null;
  const subpath = specifier.slice(packageName.length).replace(/^\//u, '');
  const exportKey = subpath.length === 0 ? '.' : `./${subpath}`;
  const target = exportedRuntimeTarget(descriptor.exports?.[exportKey]);
  if (target === null) throw new Error(`BUILD_RECEIPT_WORKSPACE_EXPORT_MISSING: ${specifier}`);
  return resolve(descriptor.root, target);
}

function javascriptReferencedSpecifiers(root, path, text) {
  const { source, diagnostics } = parseSource(path, text);
  if (diagnostics.length > 0) {
    throw new Error(`BUILD_RECEIPT_OUTPUT_SYNTAX_INVALID: ${repoRelative(root, path)}: TS${diagnostics[0].code}`);
  }
  const references = [];
  const literal = (node) => (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null);
  const importMetaUrl = (node) =>
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'url' &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.expression.name.text === 'meta';
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
      const specifier = literal(node.moduleSpecifier);
      if (specifier !== null) references.push(specifier);
    } else if (ts.isCallExpression(node)) {
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1;
      const requireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1;
      if (dynamicImport || requireCall) {
        const specifier = literal(node.arguments[0]);
        if (specifier !== null) references.push(specifier);
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' &&
      node.arguments !== undefined &&
      node.arguments.length >= 2 &&
      importMetaUrl(node.arguments[1])
    ) {
      const specifier = literal(node.arguments[0]);
      if (specifier !== null) references.push(specifier);
    }
    node.forEachChild(visit);
  };
  visit(source);
  return references;
}

function referencedSpecifiers(root, path, bytes) {
  const text = bytes.toString('utf8');
  const extension = extname(path);
  const references = [];
  const collect = (pattern) => {
    for (const match of text.matchAll(pattern)) {
      if (typeof match[1] === 'string') references.push(match[1]);
    }
  };
  if (extension === '.html') collect(/\b(?:href|src)\s*=\s*["']([^"']+)["']/gu);
  if (['.js', '.mjs', '.cjs'].includes(extension)) return javascriptReferencedSpecifiers(root, path, text);
  if (extension === '.css') {
    collect(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?/gu);
    collect(/url\(\s*["']?([^"')]+)["']?\s*\)/gu);
  }
  return references;
}

function resolveReference(root, importer, specifier, webRoot, packages) {
  const clean = specifier.split(/[?#]/u)[0];
  if (clean === '' || clean.startsWith('#') || /^(?:data|node|https?):/u.test(clean)) return null;
  let target;
  if (clean.startsWith('/')) {
    if (webRoot === null) return null;
    target = resolve(webRoot, clean.slice(1));
  } else if (clean.startsWith('.')) {
    target = resolve(dirname(importer), clean);
  } else {
    target = workspaceReference(clean, packages);
  }
  if (target === null) return null;
  if (!existsSync(target) && existsSync(`${target}.js`)) target = `${target}.js`;
  if (!existsSync(target)) throw new Error(`BUILD_RECEIPT_OUTPUT_DEPENDENCY_MISSING: ${repoRelative(root, importer)} -> ${specifier}`);
  return target;
}

function graphClosure(root, product, packages) {
  const pending = product.entries.map((entry) => resolve(root, entry));
  const seen = new Set();
  const files = [];
  while (pending.length > 0) {
    const path = pending.pop();
    const relativePath = repoRelative(root, path);
    if (seen.has(relativePath)) continue;
    seen.add(relativePath);
    const descriptor = regularOutput(root, path);
    files.push(descriptor);
    if (!moduleExtensions.has(extname(path))) continue;
    const bytes = readFileSync(path);
    for (const reference of referencedSpecifiers(root, path, bytes)) {
      const dependency = resolveReference(root, path, reference, product.webRoot === undefined ? null : resolve(root, product.webRoot), packages);
      if (dependency !== null) pending.push(dependency);
    }
  }
  return files.sort((left, right) => left.path.localeCompare(right.path, 'en-US'));
}

function treeClosure(root, product) {
  const treeRoot = resolve(root, product.root);
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name, 'en-US'))) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`BUILD_RECEIPT_OUTPUT_INVALID: ${repoRelative(root, path)}`);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(regularOutput(root, path));
      else throw new Error(`BUILD_RECEIPT_OUTPUT_INVALID: ${repoRelative(root, path)}`);
    }
  };
  walk(treeRoot);
  if (files.length === 0) throw new Error(`BUILD_RECEIPT_OUTPUT_TREE_EMPTY: ${product.root}`);
  return files;
}

export function outputClosureManifest(root, products) {
  const canonicalRoot = realpathSync(root);
  const packages = workspacePackages(canonicalRoot);
  return products.map((product) => {
    const files = product.kind === 'TREE' ? treeClosure(canonicalRoot, product) : graphClosure(canonicalRoot, product, packages);
    return {
      product: product.product,
      entries: product.kind === 'TREE' ? [product.root] : [...product.entries],
      closureDigest: digest(Buffer.from(JSON.stringify(files), 'utf8')),
      files,
    };
  });
}
