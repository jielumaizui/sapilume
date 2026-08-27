import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { windowsAgentCellOwns } from './windows-agent-cell.js';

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

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Windows Agent CI cell ownership', () => {
  it('uses the ambient CLI only outside an explicitly bound CI cell', () => {
    expect(windowsAgentCellOwns('codex', { commandPath: (name) => (name === 'codex' ? '/bin/true' : null) })).toBe(true);
    expect(windowsAgentCellOwns('cline', { commandPath: () => null })).toBe(false);
  });

  it('runs only the suite named by the matching isolated install marker', () => {
    const runnerTemp = cellRoot({ schema: 'P2_WINDOWS_AGENT_CELL_V1', suite: 'codex', executable: process.execPath });
    const probe = { activeSuite: 'codex', runnerTemp, commandPath: () => process.execPath };
    expect(windowsAgentCellOwns('codex', probe)).toBe(true);
    expect(windowsAgentCellOwns('cline', probe)).toBe(false);
  });

  it.each([
    ['missing marker', undefined, 'Windows Agent CI cell has no installation marker'],
    [
      'foreign marker',
      { schema: 'P2_WINDOWS_AGENT_CELL_V1', suite: 'cline', executable: process.execPath },
      'Windows Agent CI suite and installation marker differ',
    ],
    ['malformed marker', { suite: 'codex', executable: process.execPath }, 'Windows Agent CI suite and installation marker differ'],
  ])('fails closed for a %s', (_name, marker, message) => {
    const runnerTemp = cellRoot(marker);
    expect(() => windowsAgentCellOwns('codex', { activeSuite: 'codex', runnerTemp, commandPath: () => process.execPath })).toThrow(message);
  });

  it('rejects an ambient command when the owning cell marker names the pinned executable', () => {
    const runnerTemp = cellRoot({ schema: 'P2_WINDOWS_AGENT_CELL_V1', suite: 'codex', executable: process.execPath });
    expect(() => windowsAgentCellOwns('codex', { activeSuite: 'codex', runnerTemp, commandPath: () => '/usr/bin/false' })).toThrow(
      'Windows Agent CI command escaped its pinned installation',
    );
  });
});
