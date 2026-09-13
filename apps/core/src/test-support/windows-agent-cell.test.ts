import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { windowsAgentCellCommand } from './windows-agent-cell.js';

const roots: string[] = [];

function cellRoot(marker?: object): string {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-cell-'));
  roots.push(root);
  if (marker !== undefined) {
    const prefix = join(root, 'sapilume-agent-cli');
    mkdirSync(prefix);
    writeFileSync(join(prefix, 'agent-cell.json'), `${JSON.stringify(marker)}\n`, 'utf8');
  }
  return root;
}

function codexCell(): { readonly runnerTemp: string; readonly executable: string } {
  const runnerTemp = cellRoot();
  const prefix = join(runnerTemp, 'sapilume-agent-cli');
  mkdirSync(prefix);
  const executable = join(prefix, 'codex.cmd');
  writeFileSync(executable, 'pinned');
  const canonicalExecutable = realpathSync.native(executable);
  const executableSha256 = createHash('sha256').update('pinned').digest('hex');
  writeFileSync(
    join(prefix, 'agent-cell.json'),
    `${JSON.stringify({
      schema: 'P2_WINDOWS_AGENT_CELL_V3',
      suite: 'codex',
      executable: canonicalExecutable,
      executableIdentity: { relative: 'codex.cmd', bytes: 6, sha256: executableSha256 },
      sourceIdentity: '@openai/codex@0.146.0',
      sourceInventorySha256: 'a'.repeat(64),
      installationInventory: { fileCount: 2, treeSha256: 'b'.repeat(64) },
    })}\n`,
  );
  return { runnerTemp: realpathSync.native(runnerTemp), executable: canonicalExecutable };
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'file fixture cleanup failed',
    roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});

describe('Windows Agent CI cell ownership', () => {
  it('uses the ambient CLI only outside an explicitly bound CI cell', () => {
    expect(windowsAgentCellCommand('codex', { commandPath: (name) => (name === 'codex.cmd' ? '/bin/true' : null) })).toEqual({ executable: '/bin/true' });
    expect(windowsAgentCellCommand('cline', { commandPath: () => null })).toBeNull();
  });

  it('runs only the suite named by the matching isolated install marker', () => {
    const { runnerTemp, executable } = codexCell();
    const probe = { activeSuite: 'codex', runnerTemp, commandPath: () => '/ambient/codex.exe' };
    expect(windowsAgentCellCommand('codex', probe)).toEqual({ executable });
    expect(windowsAgentCellCommand('cline', probe)).toBeNull();
  });

  it.each([
    ['missing marker', undefined, 'Windows Agent CI cell has no installation marker'],
    [
      'foreign marker',
      {
        schema: 'P2_WINDOWS_AGENT_CELL_V3',
        suite: 'cline',
        executable: process.execPath,
        executableIdentity: { relative: 'cline.cmd', bytes: 1, sha256: 'a'.repeat(64) },
        sourceIdentity: 'cline@3.0.61',
        sourceInventorySha256: 'b'.repeat(64),
        installationInventory: { fileCount: 1, treeSha256: 'c'.repeat(64) },
      },
      'Windows Agent CI suite and installation marker differ',
    ],
    ['malformed marker', { suite: 'codex', executable: process.execPath }, 'Windows Agent CI suite and installation marker differ'],
  ])('fails closed for a %s', (_name, marker, message) => {
    const runnerTemp = cellRoot(marker);
    expect(() => windowsAgentCellCommand('codex', { activeSuite: 'codex', runnerTemp, commandPath: () => process.execPath })).toThrow(message);
  });

  it('returns the marker executable even when an ambient cross-extension command resolves first', () => {
    const { runnerTemp, executable } = codexCell();
    expect(windowsAgentCellCommand('codex', { activeSuite: 'codex', runnerTemp, commandPath: () => 'C:\\ambient\\codex.exe' })).toEqual({ executable });
  });

  it('rejects byte drift in the exact installed executable before the integration test launches it', () => {
    const { runnerTemp, executable } = codexCell();
    writeFileSync(executable, 'foreign');
    expect(() => windowsAgentCellCommand('codex', { activeSuite: 'codex', runnerTemp, commandPath: () => executable })).toThrow(
      'Windows Agent CI marker executable is not its pinned regular file',
    );
  });
});
