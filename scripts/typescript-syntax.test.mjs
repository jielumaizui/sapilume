import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSource } from './typescript-syntax.mjs';

test('shared native parser isolates changed input and language variants', () => {
  const first = parseSource('first.ts', 'export const first: number = 1;');
  for (let index = 0; index < 40; index += 1) {
    const text = `export const value${index}: number = ${index};`;
    const parsed = parseSource('same.ts', text);
    assert.equal(parsed.source.text, text);
    assert.equal(parsed.diagnostics.length, 0);
    assert.equal(parseSource('view.tsx', 'export const view = <div />;').diagnostics.length, 0);
    assert.equal(parseSource('module.mjs', 'export const value = 1;').diagnostics.length, 0);
  }
  assert.equal(first.source.text, 'export const first: number = 1;');
  assert.ok(parseSource('invalid.ts', 'export const = ;').diagnostics.length > 0);
  assert.equal(parseSource('repaired.ts', 'export const value = 2;').diagnostics.length, 0);
});
