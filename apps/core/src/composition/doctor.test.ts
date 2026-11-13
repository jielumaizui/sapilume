import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeDoctorCommand } from '../main.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { MAXIMUM_RENDERABLE_UTC_EPOCH_MS, RenderableUtcEpochMillisecondsSchema } from '../support/diagnostic-facts.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { runDoctor } from './doctor.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { nativeLockDurability } from './native-lock-durability.js';

async function readOfflineReport(...args: Parameters<typeof runDoctor>) {
  const report = runDoctor(...args);
  await expect(report).resolves.toMatchObject({
    schema: 'OFFLINE_DIAGNOSTIC_REPORT_V1',
    mode: 'OFFLINE',
    recentGapMarkers: expect.any(Array),
  });
  return report;
}

describe('sapilume doctor', () => {
  let dir: string;
  const cleanupRoots: string[] = [];

  beforeEach(() => {
    dir = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-doctor-'), cleanupRoots);
  });

  afterEach(() => {
    for (const root of cleanupRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('reports a stopped core and no gaps on a fresh data dir', async () => {
    const report = await readOfflineReport(dir);
    expect(report.coreRunning).toBe(false);
    expect(report.coreError).toBeNull();
    expect(report.gapMarkerCount).toBe(0);
    expect(report.gapMarkerError).toBeNull();
  });

  it('reports recorded gap markers without opening any database', async () => {
    writeFileSync(
      join(dir, 'platform-diagnostics.jsonl'),
      [
        JSON.stringify({ atMs: 1785000000000, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
        JSON.stringify({
          atMs: 1785000001000,
          eventKind: 'ASSISTANT_STOP_OBSERVED',
          errorCode: 'CORE_RESPONSE_INVALID',
        }),
        'not json',
      ].join('\n'),
    );

    const report = await readOfflineReport(dir);
    expect(report.gapMarkerCount).toBe(3);
    expect(report.recentGapMarkers[0]).toMatchObject({ errorCode: 'CORE_UNREACHABLE' });
    expect(report.recentGapMarkers[2]).toMatchObject({ errorCode: 'GAP_MARKER_CORRUPT' });
  });

  it('normalizes an unrenderable gap timestamp before either text or JSON output', async () => {
    expect(RenderableUtcEpochMillisecondsSchema.safeParse(0).success).toBe(true);
    expect(RenderableUtcEpochMillisecondsSchema.safeParse(MAXIMUM_RENDERABLE_UTC_EPOCH_MS).success).toBe(true);
    expect(RenderableUtcEpochMillisecondsSchema.safeParse(MAXIMUM_RENDERABLE_UTC_EPOCH_MS + 1).success).toBe(false);
    writeFileSync(
      join(dir, 'platform-diagnostics.jsonl'),
      [
        JSON.stringify({ atMs: 0, eventKind: 'MINIMUM_EPOCH', errorCode: 'CORE_UNREACHABLE' }),
        JSON.stringify({ atMs: MAXIMUM_RENDERABLE_UTC_EPOCH_MS, eventKind: 'MAXIMUM_EPOCH', errorCode: 'CORE_UNREACHABLE' }),
        JSON.stringify({ atMs: MAXIMUM_RENDERABLE_UTC_EPOCH_MS + 1, eventKind: 'OUT_OF_RANGE', errorCode: 'CORE_UNREACHABLE' }),
      ].join('\n'),
    );

    const report = await readOfflineReport(dir);
    expect(report.recentGapMarkers).toEqual([
      { atMs: 0, eventKind: 'MINIMUM_EPOCH', errorCode: 'CORE_UNREACHABLE' },
      { atMs: MAXIMUM_RENDERABLE_UTC_EPOCH_MS, eventKind: 'MAXIMUM_EPOCH', errorCode: 'CORE_UNREACHABLE' },
      { atMs: 0, eventKind: 'UNKNOWN', errorCode: 'GAP_MARKER_CORRUPT' },
    ]);
    const text = await executeDoctorCommand({ dataDir: dir, noOpen: true }, new FakePlatformAdapter(dir));
    expect(text).toContain('1970-01-01T00:00:00.000Z MINIMUM_EPOCH');
    expect(text).toContain('+275760-09-13T00:00:00.000Z MAXIMUM_EPOCH');
    const json = await executeDoctorCommand({ dataDir: dir, noOpen: true, diagnosticsJson: true }, new FakePlatformAdapter(dir));
    expect(JSON.parse(json)).toMatchObject({ recentGapMarkers: report.recentGapMarkers });
  });

  it('does not report none when a gap file exists but is unreadable', async () => {
    mkdirSync(join(dir, 'platform-diagnostics.jsonl'));

    const report = await readOfflineReport(dir);
    expect(report.gapMarkerCount).toBe(0);
    expect(report.gapMarkerError).toBe('GAP_MARKER_UNREADABLE');
  });

  it('does not disguise a damaged runtime descriptor as a normally stopped core', async () => {
    writeFileSync(join(dir, 'control-center.runtime.json'), '{"broken":');

    const report = await readOfflineReport(dir);
    expect(report.coreRunning).toBe(false);
    expect(report.coreError).toBe('RUNTIME_DESCRIPTOR_INVALID');
  });

  it('never reads the default Agent profile, even when it contains an invalid surface', async () => {
    const codexHome = join(dir, 'codex-home');
    mkdirSync(codexHome);
    mkdirSync(join(codexHome, 'config.toml'));
    const previous = process.env['CODEX_HOME'];
    process.env['CODEX_HOME'] = codexHome;
    try {
      const report = await readOfflineReport(dir);
      expect(report).not.toHaveProperty('pluginInstalled');
      expect(report).not.toHaveProperty('pluginVersion');
      expect(report).not.toHaveProperty('mcpConfigured');
      expect(report).not.toHaveProperty('pluginError');
    } finally {
      if (previous === undefined) {
        delete process.env['CODEX_HOME'];
      } else {
        process.env['CODEX_HOME'] = previous;
      }
    }
  });

  it('reads only lifecycle, active-pair and native-service facts from the offline installation owner', async () => {
    const controlRoot = join(dir, 'control');
    const payload = lifecyclePayloadFixture(dir, 'ACTIVE');
    if (payload.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
    const activePair = payload.launcherControl.installationState.activePair;
    mkdirSync(controlRoot, { recursive: true });
    mkdirSync(activePair.executableRoot, { recursive: true });
    mkdirSync(activePair.dataDir, { recursive: true });
    const baton = acquireInstallationLifecycleLock(controlRoot, 'CORE', nativeLockDurability);
    try {
      new InstallationLifecycleStore(join(controlRoot, 'installation-lifecycle.json')).create(payload, baton);
    } finally {
      baton.release();
    }
    const report = await readOfflineReport(dir, {
      lifecycle: {
        storePath: join(controlRoot, 'installation-lifecycle.json'),
        runtimeDescriptorPath: join(controlRoot, 'runtime', 'control-center.runtime.json'),
        service: {
          expectedDefinition: 'expected',
          readInstalledDefinition: () => 'expected',
          isLoaded: () => Promise.resolve(true),
          loadedPid: () => Promise.resolve(43123),
        },
      },
    });
    expect(report.installation).toMatchObject({
      storeStatus: 'VALID',
      storeVersion: 2,
      installationState: 'ACTIVE',
      activeExecutable: 'ACTIVE_EXECUTABLE',
      activeData: 'ACTIVE_DATA',
      identityStatus: 'INVALID',
      errorCode: 'ACTIVE_PAIR_IDENTITY_INVALID',
    });
    expect(report.service).toEqual({ definition: 'MATCH', loaded: true, pid: 43123, errorCode: null });
    expect(JSON.stringify(report)).not.toContain(activePair.dataDir);
  });

  it('survives a core restart: markers persist across core processes', async () => {
    writeFileSync(
      join(dir, 'platform-diagnostics.jsonl'),
      JSON.stringify({ atMs: 1785000000000, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }) + '\n',
    );
    const before = await readOfflineReport(dir);
    const after = await readOfflineReport(dir);
    expect(after.gapMarkerCount).toBe(before.gapMarkerCount);
  });

  it('formats a readable report through the CLI command path', async () => {
    writeFileSync(
      join(dir, 'platform-diagnostics.jsonl'),
      JSON.stringify({ atMs: 1785000000000, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }) + '\n',
    );
    const rendering = executeDoctorCommand({ dataDir: dir, noOpen: true }, new FakePlatformAdapter(dir));
    await expect(rendering).resolves.toContain('core: not running');
    const output = await rendering;
    expect(output).toContain('connector gaps: 1 recorded');
    expect(output).toContain('USER_PROMPT_SUBMITTED');
    expect(output).toContain('CORE_UNREACHABLE');
  });

  it('emits the same bounded offline report as SCJ1 JSON and labels deep without opening SQLite', async () => {
    const rendering = executeDoctorCommand({ dataDir: dir, noOpen: true, diagnosticsJson: true, diagnosticsDeep: true }, new FakePlatformAdapter(dir));
    await expect(rendering).resolves.toContain('OFFLINE_DIAGNOSTIC_REPORT_V1');
    const output = await rendering;
    const report = JSON.parse(output) as { schema: string; mode: string; cost: string };
    expect(report).toMatchObject({ schema: 'OFFLINE_DIAGNOSTIC_REPORT_V1', mode: 'OFFLINE', cost: 'FULL' });
  });
});
