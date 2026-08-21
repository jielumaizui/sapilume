import { readdirSync, statSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  const specifiers = new Set<string>();
  const staticImport = /\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicImport = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const pattern of [staticImport, dynamicImport]) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier?.startsWith('.')) specifiers.add(specifier);
    }
  }
  return [...specifiers];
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
  it('keeps production modules acyclic, including type-only dependencies', async () => {
    const files = productionTypescriptFiles(SOURCE_ROOT);
    const known = new Set(files);
    const graph = new Map<string, readonly string[]>();
    for (const file of files) {
      const source = await import('node:fs/promises').then(({ readFile }) => readFile(file, 'utf8'));
      const dependencies = relativeImports(source).flatMap((specifier) => {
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
