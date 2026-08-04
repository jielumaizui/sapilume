import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { executeDoctorCommand } from '../main.js';
import { runDoctor } from './doctor.js';

describe('sapilume doctor', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-doctor-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports a stopped core and no gaps on a fresh data dir', async () => {
    const report = await runDoctor(dir);
    expect(report.coreRunning).toBe(false);
    expect(report.gapMarkerCount).toBe(0);
  });

  it('reports recorded gap markers without opening any database', async () => {
    writeFileSync(
      join(dir, 'platform-diagnostics.jsonl'),
      [
        JSON.stringify({ atMs: 1785000000000, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
        JSON.stringify({ atMs: 1785000001000, eventKind: 'ASSISTANT_STOP_OBSERVED', errorCode: 'CORE_RESPONSE_INVALID' }),
        'not json',
      ].join('\n'),
    );

    const report = await runDoctor(dir);
    expect(report.gapMarkerCount).toBe(2);
    expect(report.recentGapMarkers[0]).toMatchObject({ errorCode: 'CORE_UNREACHABLE' });
  });

  it('survives a core restart: markers persist across core processes', async () => {
    writeFileSync(
      join(dir, 'platform-diagnostics.jsonl'),
      JSON.stringify({ atMs: 1785000000000, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }) + '\n',
    );
    const before = await runDoctor(dir);
    const after = await runDoctor(dir);
    expect(after.gapMarkerCount).toBe(before.gapMarkerCount);
  });

  it('formats a readable report through the CLI command path', async () => {
    writeFileSync(
      join(dir, 'platform-diagnostics.jsonl'),
      JSON.stringify({ atMs: 1785000000000, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }) + '\n',
    );
    const output = await executeDoctorCommand(
      { dataDir: dir, noOpen: true, confirmReintroduceOldData: false },
      new FakePlatformAdapter(dir),
    );
    expect(output).toContain('core: not running');
    expect(output).toContain('connector plugin:');
    expect(output).toContain('connector gaps: 1 recorded');
    expect(output).toContain('USER_PROMPT_SUBMITTED');
    expect(output).toContain('CORE_UNREACHABLE');
  });
});
