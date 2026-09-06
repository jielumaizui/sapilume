import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const tokensPath = join(sourceRoot, 'design-system', 'tokens.css');
const definitionPattern = /(--[A-Za-z0-9_-]+)\s*:/gu;
const referencePattern = /var\(\s*(--[A-Za-z0-9_-]+)(\s*,)?/gu;

function cssFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return cssFiles(path);
    return entry.isFile() && entry.name.endsWith('.css') ? [path] : [];
  });
}

function matches(pattern: RegExp, source: string): readonly RegExpMatchArray[] {
  return [...source.matchAll(pattern)];
}

describe('Control Center design-token consumers', () => {
  it('defines every CSS variable reference that has no explicit fallback', () => {
    const tokenSource = readFileSync(tokensPath, 'utf8');
    const globalDefinitions = new Set(matches(definitionPattern, tokenSource).map((match) => match[1]!));
    const undefinedReferences: string[] = [];
    for (const path of cssFiles(sourceRoot)) {
      const source = readFileSync(path, 'utf8');
      const localDefinitions = new Set(matches(definitionPattern, source).map((match) => match[1]!));
      for (const reference of matches(referencePattern, source)) {
        const token = reference[1]!;
        const hasFallback = reference[2] !== undefined;
        if (!hasFallback && !globalDefinitions.has(token) && !localDefinitions.has(token)) {
          const line = source.slice(0, reference.index).split('\n').length;
          undefinedReferences.push(`${path.slice(sourceRoot.length + 1)}:${line} ${token}`);
        }
      }
    }
    expect(undefinedReferences).toEqual([]);
  });

  it('keeps the repaired semantic colors available in both dawn and moon themes', () => {
    const source = readFileSync(tokensPath, 'utf8');
    for (const token of ['--honey', '--muted', '--surface']) {
      expect(matches(new RegExp(`${token}\\s*:`, 'gu'), source)).toHaveLength(2);
    }
    expect(matches(/--type-body-small-size\s*:/gu, source)).toHaveLength(1);
  });
});
