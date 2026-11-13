import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, expect, it, vi } from 'vitest';
import { directoryScan } from '../../platform/directory-scan.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { enumerateDirectory } from './source-directory-scan-fs.js';

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  runAllCleanups(
    'directory enumeration fixture cleanup failed',
    roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});

function fixture(names: readonly string[]): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sapilume-directory-enumeration-')));
  roots.push(root);
  if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
  for (const name of names) writeFileSync(join(root, name), 'synthetic');
  return root;
}

async function scan(root: string) {
  const stats = lstatSync(root, { bigint: true });
  const result = await enumerateDirectory(root, Date.now() + 60_000, String(stats.dev), String(stats.ino), new AbortController().signal);
  try {
    return { names: result.files.map((file) => file.relativePath), gaps: result.gaps, unsupported: result.unsupported, folds: result.foldDuplicates };
  } finally {
    result.anchor?.close();
  }
}

it.runIf(process.platform !== 'win32')('enumerates actual names without allocating re-encoded copies', async () => {
  const names = Array.from({ length: 64 }, (_, index) => `${index}.md`);
  const root = fixture(names);
  const expected = new Set(names);
  const encode = vi.spyOn(Buffer, 'from');

  const result = await scan(root);

  expect(result.names).toEqual([...names].sort());
  expect(result.gaps).toEqual([]);
  expect(result.unsupported).toEqual([]);
  expect(encode.mock.calls.filter(([value]) => typeof value === 'string' && expected.has(value))).toHaveLength(0);
});

it('preserves valid multibyte, supplementary, decomposed and replacement-character names', async () => {
  const names = ['ascii.md', 'é.md', '中.md', '🧠.md', 'cafe\u0301.md', '\uFFFD.md'];
  const result = await scan(fixture(names));

  expect([...result.names].sort()).toEqual(names.map((name) => name.normalize('NFC')).sort());
  expect(result.gaps).toEqual([]);
  expect(result.unsupported).toEqual([]);
  expect(result.folds).toBe(0);
});

it.runIf(process.platform !== 'win32').each([
  ['invalid leading byte', [0xff]],
  ['lone continuation', [0x80]],
  ['overlong encoding', [0xc0, 0xaf]],
  ['truncated sequence', [0xe2, 0x82]],
  ['encoded surrogate', [0xed, 0xa0, 0x80]],
  ['out-of-range scalar', [0xf4, 0x90, 0x80, 0x80]],
] as const)('keeps a blocking gap for %s without aliasing a valid replacement-character file', async (_label, bytes) => {
  const root = fixture(['\uFFFD.md']);
  const malformed = Buffer.concat([Buffer.from(bytes), Buffer.from('.md')]);
  const page = directoryScan.page;
  let injected = false;
  vi.spyOn(directoryScan, 'page').mockImplementation((handle) => {
    const names = page(handle);
    if (names !== null && !injected) {
      injected = true;
      return [...names, malformed];
    }
    return names;
  });

  const result = await scan(root);

  expect(injected).toBe(true);
  expect(result.names).toEqual(['\uFFFD.md']);
  expect(result.gaps).toEqual(['.']);
  expect(result.unsupported).toEqual([]);
  expect(result.folds).toBe(0);
});
