import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { windowsAgentCellCommand } from '../../test-support/windows-agent-cell.js';
import { CodexAppServerClient } from './codex-app-server-client.js';
import { createCodexPlatformPolicy } from './codex-platform-policy.js';

const formalCodexCell =
  process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1' && process.env['SAPILUME_WINDOWS_CI_SUITE'] === 'codex';
const localOptIn = process.env['SAPILUME_ALLOW_WINDOWS_CI'] !== '1' && process.env['SAPILUME_ALLOW_CODEX_APP_SERVER_REAL'] === '1';
const cellCommand = formalCodexCell ? windowsAgentCellCommand('codex') : null;
if (formalCodexCell && cellCommand === null) throw new Error('CODEX_APP_SERVER_WINDOWS_CELL_COMMAND_MISSING');
const directories: string[] = [];

afterEach(() => {
  const cleanups: Array<() => void> = [];
  while (directories.length > 0) {
    const directory = directories.pop()!;
    cleanups.push(() => rmSync(directory, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 5 : 0, retryDelay: 100 }));
  }
  productionResourceCleanupPolicy.run('Codex app-server fixture cleanup failed', cleanups);
});

describe.skipIf(!formalCodexCell && !localOptIn)('real isolated Codex app-server', () => {
  it('initializes and performs a read-only state-database thread listing', {
    timeout: 60_000,
  }, async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-real-'));
    directories.push(codexHome);
    const pages = await new CodexAppServerClient({
      codexHome,
      ...(cellCommand === null ? {} : { executable: cellCommand.executable }),
      processLifecycle: createCodexPlatformPolicy().processLifecycle,
    }).list({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 });
    expect(pages).toEqual([
      { archived: false, page: expect.objectContaining({ data: [], nextCursor: null }) },
      { archived: true, page: expect.objectContaining({ data: [], nextCursor: null }) },
    ]);
  });
});
