import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexPluginRepairStatus, repairCodexPlugin } from './codex-plugin-repair.js';

/** Repair orchestration against the real Codex CLI with isolated homes. */
describe('codex plugin repair orchestration', () => {
  let scratch: string;
  let codexHome: string;
  let dataDir: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'sapilume-repair-'));
    codexHome = join(scratch, 'codex-home');
    dataDir = join(scratch, 'data');
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('installs, repairs after damage and verifies through the file probe', {
    timeout: 120_000,
  }, async () => {
    const installed = await repairCodexPlugin(codexHome, dataDir);
    expect(installed).toMatchObject({
      pluginInstalled: true,
      pluginEnabled: true,
      installedVersion: '0.1.0',
      mcpServerConfigured: true,
    });

    // Damage the cache copy, then repair.
    rmSync(join(codexHome, 'plugins', 'cache'), { recursive: true, force: true });
    expect((await codexPluginRepairStatus(codexHome)).pluginInstalled).toBe(false);

    const repaired = await repairCodexPlugin(codexHome, dataDir);
    expect(repaired.pluginInstalled).toBe(true);
  },);
});
