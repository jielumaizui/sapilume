import { parseSource } from '../../../../scripts/typescript-syntax.mjs';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript/unstable/ast';
import { describe, expect, it } from 'vitest';

const SOURCE_ROOT = fileURLToPath(new URL('..', import.meta.url));

function productionTypescriptFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = resolve(directory, entry);
    if (statSync(path).isDirectory()) {
      return entry === 'test-support' ? [] : productionTypescriptFiles(path);
    }
    return /\.tsx?$/.test(entry) && !/\.(?:test|spec)\.tsx?$/.test(entry) && !entry.endsWith('.d.ts') ? [path] : [];
  });
}

function relativeImports(source: string): readonly string[] {
  const file = parseSource('imports.ts', source).source;
  const references = new Set<string>();
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.moduleSpecifier.text.startsWith('.')) references.add(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      if (node.arguments[0].text.startsWith('.')) references.add(node.arguments[0].text);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      if (node.argument.literal.text.startsWith('.')) references.add(node.argument.literal.text);
    }
    if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression)) {
      if (node.expression.text.startsWith('.')) references.add(node.expression.text);
    }
    node.forEachChild(visit);
  };
  visit(file);
  return [...references];
}

function resolveTypescriptImport(importer: string, specifier: string, known: ReadonlySet<string>): string | null {
  const raw = resolve(dirname(importer), specifier);
  const candidates =
    extname(raw) === '.js'
      ? [raw.slice(0, -3) + '.ts', raw.slice(0, -3) + '.tsx']
      : extname(raw) === '.mjs'
        ? [raw.slice(0, -4) + '.mts']
        : [raw, `${raw}.ts`, `${raw}.tsx`, resolve(raw, 'index.ts'), resolve(raw, 'index.tsx')];
  return candidates.find((candidate) => known.has(candidate)) ?? null;
}

function stronglyConnectedComponents(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  const visit = (node: string): void => {
    const index = nextIndex;
    nextIndex += 1;
    indices.set(node, index);
    lowLinks.set(node, index);
    stack.push(node);
    onStack.add(node);

    for (const dependency of graph.get(node) ?? []) {
      if (!indices.has(dependency)) {
        visit(dependency);
        lowLinks.set(node, Math.min(lowLinks.get(node) ?? index, lowLinks.get(dependency) ?? index));
      } else if (onStack.has(dependency)) {
        lowLinks.set(node, Math.min(lowLinks.get(node) ?? index, indices.get(dependency) ?? index));
      }
    }

    if (lowLinks.get(node) !== indices.get(node)) return;
    const component: string[] = [];
    let member: string | undefined;
    do {
      member = stack.pop();
      if (member === undefined) break;
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    components.push(component);
  };

  for (const node of graph.keys()) {
    if (!indices.has(node)) visit(node);
  }
  return components;
}

describe('Core import architecture', () => {
  it('reads actual import syntax without inventing dependencies from comments or strings', () => {
    expect(
      relativeImports(`
      // import ignored from './comment.js';
      const text = "export * from './string.js'";
      import { first } from './first.js';
      import type { Shape } from './shape.js';
      import './side-effect.js';
      export { value } from './value.js';
      export type { Other } from './other.js';
      const lazy = import('./lazy.js');
      type Imported = import('./type.js').Imported;
      import external = require('./external.js');
      import { second } from './first.js';
      import { packageValue } from 'package-name';
    `),
    ).toEqual(['./first.js', './shape.js', './side-effect.js', './value.js', './other.js', './lazy.js', './type.js', './external.js']);
    expect(
      stronglyConnectedComponents(
        new Map([
          ['a', ['b']],
          ['b', ['a']],
          ['c', []],
        ]),
      ),
    ).toEqual([['b', 'a'], ['c']]);
  });

  it('keeps production modules acyclic, including type-only dependencies', () => {
    const files = productionTypescriptFiles(SOURCE_ROOT);
    const known = new Set(files);
    const graph = new Map<string, readonly string[]>();
    for (const file of files) {
      const dependencies = relativeImports(readFileSync(file, 'utf8')).flatMap((specifier) => {
        const target = resolveTypescriptImport(file, specifier, known);
        return target === null ? [] : [target];
      });
      graph.set(file, [...new Set(dependencies)]);
    }

    const cycles = stronglyConnectedComponents(graph)
      .filter((component) => component.length > 1)
      .map((component) => component.map((path) => relative(SOURCE_ROOT, path)).sort())
      .sort((left, right) => left.join('/').localeCompare(right.join('/')));

    expect(cycles, 'production import SCCs').toEqual([]);
  });
});
