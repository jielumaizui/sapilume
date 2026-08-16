import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAppServerThreadClient } from './codex-app-server-thread-client.js';

const enabled = process.env['SAPILUME_ALLOW_CODEX_APP_SERVER_REAL'] === '1';
const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe.skipIf(!enabled)('real isolated Codex app-server', () => {
  it('initializes and performs a read-only state-database thread listing', {
    timeout: 60_000,
  }, async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-real-'));
    directories.push(codexHome);
    const pages = await new CodexAppServerThreadClient({ codexHome }).list({
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 30_000,
    });
    expect(pages).toEqual([
      { archived: false, page: expect.objectContaining({ data: [], nextCursor: null }) },
      { archived: true, page: expect.objectContaining({ data: [], nextCursor: null }) },
    ]);
  });
});
