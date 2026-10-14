import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { replaceNativeFileDefinition } from './native-definition-files.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-definition-files-'));
  roots.push(root);
  mkdirSync(join(root, 'plugin'));
  const files = ['manifest', 'entry'].map((name) => ({ path: join(root, 'plugin', name), content: `old ${name}` }));
  for (const file of files) writeFileSync(file.path, file.content);
  const before = { objectRef: join(root, 'plugin'), files };
  const after = { ...before, files: files.map((file) => ({ ...file, content: file.content.replace('old', 'new') })) };
  return { before, after };
}
describe('native definition exact publication', () => {
  it('resumes a partial multi-file update', () => {
    const { before, after } = fixture();
    writeFileSync(after.files[0]!.path, after.files[0]!.content);
    replaceNativeFileDefinition(before, after);
    replaceNativeFileDefinition(before, after);
    for (const file of after.files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
  });
  it('checks every preimage before writing any file and rejects changed identities', () => {
    const { before, after } = fixture();
    writeFileSync(before.files[1]!.path, 'foreign');
    expect(() => replaceNativeFileDefinition(before, after)).toThrow(/outside/u);
    expect(readFileSync(before.files[0]!.path, 'utf8')).toBe(before.files[0]!.content);
    expect(() => replaceNativeFileDefinition({ ...before, objectRef: '/foreign' }, after)).toThrow(/identity/u);
    expect(() => replaceNativeFileDefinition({ ...before, files: before.files.slice(1) }, after)).toThrow(/denominator/u);
  });
});
