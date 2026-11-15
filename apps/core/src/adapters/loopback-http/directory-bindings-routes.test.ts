import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { type RunningCore, startCore } from '../../composition/root.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort, loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';

const tempDirectories: string[] = [];
const runningCores: RunningCore[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of runningCores.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const directory of tempDirectories.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'directory bindings HTTP fixture cleanup failed');
});

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-directory-http-'));
  tempDirectories.push(dataDir);
  const uiDir = join(dataDir, 'ui');
  mkdirSync(join(uiDir, 'assets'), { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const core = await startCore({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  runningCores.push(core);
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('missing browser ticket');
  const bootstrapped = await http({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: {
      host: canonical.host,
      origin: canonical.origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ticket }),
  });
  expect(bootstrapped.status).toBe(200);
  const session = JSON.parse(bootstrapped.body) as { sessionToken: string; csrfToken: string };
  const readHeaders = {
    host: canonical.host,
    origin: canonical.origin,
    'x-sapilume-web-session': session.sessionToken,
  };
  const commandHeaders = {
    ...readHeaders,
    'content-type': 'application/json',
    'x-sapilume-csrf': session.csrfToken,
  };
  const createdRoot = mkdtempSync(join(tmpdir(), 'sapilume-directory-root-'));
  if (process.platform === 'win32') tempDirectories.push(createdRoot);
  const root = realpathSync.native(createdRoot);
  if (process.platform !== 'win32') tempDirectories.push(root);
  return { core, readHeaders, commandHeaders, root };
}

describe('directory binding routes', () => {
  it('looks up only the current user canonical binding without touching the directory or starting work', async () => {
    const { core, commandHeaders, readHeaders, root } = await fixture();
    const owner = core.stack.sourceEvidence.directorySync;
    const userId = core.stack.userControl.getState().userId;
    const lookup = (body: unknown, headers = commandHeaders) =>
      http({
        port: core.port,
        path: '/api/v1/directory-bindings/lookup',
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    const absent = await lookup({ rootPath: root });
    expect(absent.status).toBe(200);
    expect(JSON.parse(absent.body)).toEqual({ bindingId: null });
    const current = owner.bindDirectory({ userId, rootPath: root });
    expect(owner.directoryBindingByRoot('different-user', root)).toBeNull();
    const moved = `${root}-moved`;
    renameSync(root, moved);
    tempDirectories.push(moved);
    const resolved = await lookup({ rootPath: root });
    expect(resolved.status).toBe(200);
    expect(JSON.parse(resolved.body)).toEqual({ bindingId: current.bindingId });
    expect(owner.directoryBinding(current.bindingId)).toEqual(current);
    expect(owner.latestScanOperation(current.bindingId)).toBeNull();
    expect((await lookup({ rootPath: root }, { ...commandHeaders, 'x-sapilume-csrf': '' })).status).toBe(403);
    expect((await lookup({ rootPath: root }, { ...commandHeaders, 'x-sapilume-web-session': '' })).status).toBe(401);
    expect((await lookup({ rootPath: root, userId: 'different-user' })).status).toBe(400);
    // This canonical lookup is not constrained by an encoded URL or a fresh filesystem preview.
    const longRoot = await lookup({ rootPath: `C:\\${'目录'.repeat(4_096)}` });
    expect(longRoot.status).toBe(200);
    expect(JSON.parse(longRoot.body)).toEqual({ bindingId: null });
    owner.retireDirectoryBinding({ bindingId: current.bindingId });
    expect(JSON.parse((await lookup({ rootPath: root })).body)).toEqual({ bindingId: null });
    expect(owner.latestScanOperation(current.bindingId)).toBeNull();
    const dataUses = await http({ port: core.port, path: '/api/v1/directory-bindings', headers: readHeaders });
    expect(dataUses.status).toBe(200);
    expect(JSON.parse(dataUses.body).bindings.every((binding: { grantPermissionId: string | null }) => binding.grantPermissionId === null)).toBe(true);
  });

  it('runs preview → bind → list → detail → scan → retire over the typed contract', async () => {
    const { core, readHeaders, commandHeaders, root } = await fixture();
    writeFileSync(join(root, 'a.md'), '# alpha\n');
    writeFileSync(join(root, 'notes.exe'), 'MZ synthetic');

    const unauthorized = await http({
      port: core.port,
      path: '/api/v1/directory-bindings',
      headers: { host: new URL(core.url).host },
    });
    expect(unauthorized.status).toBe(401);
    expect(JSON.parse(unauthorized.body)).toEqual({ error: { code: 'WEB_SESSION_INVALID' } });

    const preview = await http({
      port: core.port,
      path: '/api/v1/directory-bindings/preview',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ rootPath: root }),
    });
    expect(preview.status).toBe(200);
    expect(JSON.parse(preview.body)).toMatchObject({
      rootPath: root,
      identityAvailable: true,
      existingBindingId: null,
      totalFiles: 2,
      supportedFiles: 1,
      unsupportedFiles: 1,
      oversizeFiles: 0,
      truncated: false,
    });
    // Preview is read-only: no binding exists afterwards.
    const emptyList = await http({
      port: core.port,
      path: '/api/v1/directory-bindings',
      headers: readHeaders,
    });
    expect(JSON.parse(emptyList.body)).toEqual({ bindings: [], nextCursor: null });

    const missing = await http({
      port: core.port,
      path: '/api/v1/directory-bindings/preview',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ rootPath: join(root, 'missing') }),
    });
    expect(missing.status).toBe(400);
    expect(JSON.parse(missing.body)).toEqual({ error: { code: 'DIRECTORY_BINDING_INVALID' } });

    const created = await http({
      port: core.port,
      path: '/api/v1/directory-bindings',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ rootPath: root, confirm: true }),
    });
    expect(created.status).toBe(200);
    const createdBody = JSON.parse(created.body);
    expect(createdBody.binding).toMatchObject({
      rootPath: root,
      state: 'ACTIVE',
      scanGeneration: 1,
    });
    expect(createdBody.binding.grantPermissionId).toEqual(expect.any(String));
    expect(createdBody.scan).toMatchObject({ scanGeneration: 1, state: 'PENDING' });
    expect(createdBody.dataUses.find((overview: { useKind: string }) => overview.useKind === 'DIRECTORY_SYNC').grants).toHaveLength(1);
    const bindingId = createdBody.binding.bindingId as string;

    // The MAINTENANCE lane drains the first scan; the read model reports it.
    let listed: { bindings: Array<{ latestScan: { state: string } | null }> } | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await http({
        port: core.port,
        path: '/api/v1/directory-bindings',
        headers: readHeaders,
      });
      listed = JSON.parse(response.body);
      if (listed!.bindings[0]?.latestScan?.state === 'COMPLETED') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(listed!.bindings[0]).toMatchObject({
      rootPath: root,
      state: 'ACTIVE',
      latestScan: {
        state: 'COMPLETED',
        counts: { new: 1, changed: 0, moved: 0, missing: 0, unsupported: 1, gap: 0 },
      },
    });

    const detail = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}?limit=1`,
      headers: readHeaders,
    });
    const detailBody = JSON.parse(detail.body);
    expect(detailBody.binding.bindingId).toBe(bindingId);
    expect(detailBody.binding.activeSourceCount).toBe(1);
    expect(detailBody.totalEntries).toBe(2);
    expect(detailBody.entries).toHaveLength(1);
    expect(detailBody.nextCursor).toEqual(expect.any(String));
    const secondPage = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}?limit=1&cursor=${encodeURIComponent(detailBody.nextCursor)}`,
      headers: readHeaders,
    });
    const secondPageBody = JSON.parse(secondPage.body);
    expect(secondPageBody.entries).toHaveLength(1);
    expect(secondPageBody.totalEntries).toBe(2);
    expect(secondPageBody.nextCursor).toBeNull();
    const outcomes = [detailBody.entries[0].lastOutcome, secondPageBody.entries[0].lastOutcome].sort();
    expect(outcomes).toEqual(['NEW_COMMITTED', 'TERMINAL_UNSUPPORTED']);

    // GETs are pure reads: the observable owner facts stay byte-identical.
    const observedBefore = JSON.parse(
      (
        await http({
          port: core.port,
          path: `/api/v1/directory-bindings/${bindingId}`,
          headers: readHeaders,
        })
      ).body,
    ).binding;
    await http({ port: core.port, path: '/api/v1/directory-bindings', headers: readHeaders });
    await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}`,
      headers: readHeaders,
    });
    const observedAfter = JSON.parse(
      (
        await http({
          port: core.port,
          path: `/api/v1/directory-bindings/${bindingId}`,
          headers: readHeaders,
        })
      ).body,
    ).binding;
    expect(observedAfter).toEqual(observedBefore);

    const scanned = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}/scans`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(scanned.status).toBe(200);
    expect(JSON.parse(scanned.body).scan).toMatchObject({ scanGeneration: 2, state: 'PENDING' });

    const retirePreview = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}/retire`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: false }),
    });
    expect(JSON.parse(retirePreview.body)).toMatchObject({ executed: false, drainSourceCount: 1 });

    // The drain denominator moved since the preview: a new file was committed
    // by scan generation 3, so a confirm carrying the stale expectation is
    // rejected with the current count.
    writeFileSync(join(root, 'late.md'), '# late\n');
    let thirdScanCompleted = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (process.platform !== 'win32') {
        const response = await http({
          port: core.port,
          path: `/api/v1/directory-bindings/${bindingId}/scans`,
          method: 'POST',
          headers: commandHeaders,
          body: JSON.stringify({ confirm: true }),
        });
        expect(response.status).toBe(200);
      }
      const current = JSON.parse(
        (
          await http({
            port: core.port,
            path: `/api/v1/directory-bindings/${bindingId}`,
            headers: readHeaders,
          })
        ).body,
      ).binding;
      if (process.platform === 'win32' && current.latestScan?.scanGeneration === 2 && current.latestScan.state === 'COMPLETED') {
        const response = await http({
          port: core.port,
          path: `/api/v1/directory-bindings/${bindingId}/scans`,
          method: 'POST',
          headers: commandHeaders,
          body: JSON.stringify({ confirm: true }),
        });
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body).scan.scanGeneration).toBe(3);
      }
      if (current.latestScan !== null && current.latestScan.scanGeneration >= 3 && current.latestScan.state === 'COMPLETED') {
        thirdScanCompleted = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (process.platform === 'win32') expect(thirdScanCompleted).toBe(true);
    const drifted = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}/retire`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true, expectedDrainSourceCount: 1 }),
    });
    expect(drifted.status).toBe(409);
    expect(JSON.parse(drifted.body)).toEqual({
      error: { code: 'DIRECTORY_RETIRE_DRIFT', details: { actualDrainSourceCount: 2 } },
    });

    // A running scan blocks retire until it settles.
    let retired: { executed: boolean; drainSourceCount: number } | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await http({
        port: core.port,
        path: `/api/v1/directory-bindings/${bindingId}/retire`,
        method: 'POST',
        headers: commandHeaders,
        body: JSON.stringify({ confirm: true }),
      });
      retired = JSON.parse(response.body);
      if (retired!.executed) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(retired).toMatchObject({ executed: true, drainSourceCount: 2 });

    const finalList = await http({
      port: core.port,
      path: '/api/v1/directory-bindings',
      headers: readHeaders,
    });
    expect(JSON.parse(finalList.body).bindings[0]).toMatchObject({ state: 'RETIRED' });

    // Retire drained the Source through the deletion chain (owner truth).
    const sources = await http({
      port: core.port,
      path: '/api/v1/sources',
      headers: readHeaders,
    });
    const sourceRows = JSON.parse(sources.body).rows as Array<{
      sourceId: string;
      displayName: string | null;
      lifecycleState: string;
    }>;
    expect(sourceRows).toHaveLength(2);
    const alpha = sourceRows.find((row) => row.displayName === 'a.md')!;
    const sourceDetail = await http({
      port: core.port,
      path: `/api/v1/sources/${alpha.sourceId}`,
      headers: readHeaders,
    });
    expect(JSON.parse(sourceDetail.body)).toMatchObject({ lifecycleState: 'CONTENT_REMOVED' });
    const expectRemovedProjection = async () => {
      const projected = await http({
        port: core.port,
        path: '/api/v1/sources',
        headers: readHeaders,
      });
      expect((JSON.parse(projected.body).rows as Array<{ lifecycleState: string }>).map((row) => row.lifecycleState)).toEqual([
        'CONTENT_REMOVED',
        'CONTENT_REMOVED',
      ]);
    };
    if (process.platform === 'win32') {
      await vi.waitFor(expectRemovedProjection, { timeout: 1_000, interval: 50 });
    } else {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await expectRemovedProjection();
    }

    const rejectedScan = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}/scans`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(rejectedScan.status).toBe(409);
    expect(JSON.parse(rejectedScan.body)).toEqual({ error: { code: 'DIRECTORY_BINDING_SUSPENDED' } });

    const unknown = await http({
      port: core.port,
      path: '/api/v1/directory-bindings/binding-missing',
      headers: readHeaders,
    });
    expect(unknown.status).toBe(404);
    expect(JSON.parse(unknown.body)).toEqual({ error: { code: 'DIRECTORY_BINDING_UNKNOWN' } });
  }, 20_000);

  it('keeps a new ACTIVE binding on the first page and exposes the full retired history by cursor', async () => {
    const { core, readHeaders } = await fixture();
    const userId = core.stack.userControl.getState().userId;
    for (let index = 0; index < 100; index += 1) {
      core.stack.db.run(
        `INSERT INTO se_directory_bindings (
           binding_id, user_id, root_path, root_dev, root_ino, state,
           scan_generation, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, NULL, NULL, 'RETIRED', 0, ?, ?)`,
        `binding-retired-${String(index).padStart(3, '0')}`,
        userId,
        `/retired/${index}`,
        index,
        index,
      );
    }
    core.stack.db.run(
      `INSERT INTO se_directory_bindings (
         binding_id, user_id, root_path, root_dev, root_ino, state,
         scan_generation, created_at_ms, updated_at_ms
       ) VALUES ('binding-active-newest', ?, '/active/newest', NULL, NULL, 'ACTIVE', 0, 1000, 1000)`,
      userId,
    );

    const grantReads = vi.spyOn(core.stack.dataLifecycle, 'listCurrentGrantedGrants');
    const first = await http({ port: core.port, path: '/api/v1/directory-bindings', headers: readHeaders });
    expect(first.status).toBe(200);
    const firstBody = JSON.parse(first.body) as { bindings: Array<{ bindingId: string; state: string }>; nextCursor: string | null };
    expect(firstBody.bindings).toHaveLength(100);
    expect(firstBody.bindings[0]).toMatchObject({ bindingId: 'binding-active-newest', state: 'ACTIVE' });
    expect(firstBody.nextCursor).toEqual(expect.any(String));
    expect(grantReads).toHaveBeenCalledTimes(1);

    grantReads.mockClear();
    const second = await http({
      port: core.port,
      path: `/api/v1/directory-bindings?cursor=${encodeURIComponent(firstBody.nextCursor!)}`,
      headers: readHeaders,
    });
    expect(second.status).toBe(200);
    const secondBody = JSON.parse(second.body) as { bindings: Array<{ bindingId: string }>; nextCursor: string | null };
    expect(secondBody.bindings).toEqual([{ bindingId: 'binding-retired-099' }].map((binding) => expect.objectContaining(binding)));
    expect(secondBody.nextCursor).toBeNull();
    expect(grantReads).toHaveBeenCalledTimes(1);

    const invalid = await http({ port: core.port, path: '/api/v1/directory-bindings?cursor=not-a-canonical-cursor', headers: readHeaders });
    expect(invalid.status).toBe(400);
    expect(JSON.parse(invalid.body)).toEqual({ error: { code: 'DIRECTORY_BINDING_CURSOR_INVALID' } });
  }, 20_000);

  it('pages arbitrary-length relative paths with a fixed cursor and restarts typed stale cursors', async () => {
    const { core, readHeaders } = await fixture();
    const userId = core.stack.userControl.getState().userId;
    const paths = [`a/${'a'.repeat(1_022)}`, `b/${'界'.repeat(400)}`, `c/${'c'.repeat(2_900)}`, `d/${'d'.repeat(1_023)}`];
    for (const [bindingId, scanGeneration] of [
      ['binding-long', 7],
      ['binding-other', 8],
    ] as const) {
      core.stack.db.run(
        `INSERT INTO se_directory_bindings (
           binding_id, user_id, root_path, root_dev, root_ino, state,
           scan_generation, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, NULL, NULL, 'ACTIVE', ?, 1, 1)`,
        bindingId,
        userId,
        `/${bindingId}`,
        scanGeneration,
      );
    }
    const insertEntry = (bindingId: string, relativePath: string) =>
      core.stack.db.run(
        `INSERT INTO se_directory_entries (
           binding_id, relative_path, identity_quality, entry_dev, entry_ino,
           byte_length, mtime_ns, content_sha256, source_id, last_outcome,
           last_scan_generation, updated_at_ms
         ) VALUES (?, ?, 'PATH_SCOPED', NULL, NULL, 1, NULL, NULL, NULL, 'TERMINAL_UNSUPPORTED', 7, 1)`,
        bindingId,
        relativePath,
      );
    for (const relativePath of paths) insertEntry('binding-long', relativePath);
    insertEntry('binding-other', 'other-a');
    insertEntry('binding-other', 'other-b');

    const observed: string[] = [];
    let cursor: string | null = null;
    let firstCursor: string | null = null;
    do {
      const response = await http({
        port: core.port,
        path: `/api/v1/directory-bindings/binding-long?limit=1${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
        headers: readHeaders,
      });
      expect(response.status).toBe(200);
      const body = JSON.parse(response.body) as { cursorState: string; entries: Array<{ relativePath: string }>; nextCursor: string | null };
      expect(body.cursorState).toBe('CURRENT');
      expect(body.entries).toHaveLength(1);
      observed.push(body.entries[0]!.relativePath);
      if (process.platform === 'win32') expect(observed).toEqual(paths.slice(0, observed.length));
      if (firstCursor === null) firstCursor = body.nextCursor;
      cursor = body.nextCursor;
    } while (cursor !== null);
    expect(observed).toEqual(paths);
    expect(new Set(observed).size).toBe(paths.length);
    expect(firstCursor!.length).toBeLessThan(80);

    core.stack.db.run(`UPDATE se_directory_bindings SET scan_generation = 8 WHERE binding_id = 'binding-long'`);
    const generationStale = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/binding-long?limit=1&cursor=${encodeURIComponent(firstCursor!)}`,
      headers: readHeaders,
    });
    expect(JSON.parse(generationStale.body)).toMatchObject({ cursorState: 'STALE_RESTARTED', entries: [{ relativePath: paths[0] }] });

    const currentFirst = JSON.parse((await http({ port: core.port, path: '/api/v1/directory-bindings/binding-long?limit=1', headers: readHeaders })).body) as {
      nextCursor: string;
    };
    core.stack.db.run(`DELETE FROM se_directory_entries WHERE binding_id = 'binding-long' AND relative_path = ?`, paths[0]!);
    const deletedStale = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/binding-long?limit=1&cursor=${encodeURIComponent(currentFirst.nextCursor)}`,
      headers: readHeaders,
    });
    expect(JSON.parse(deletedStale.body)).toMatchObject({ cursorState: 'STALE_RESTARTED', entries: [{ relativePath: paths[1] }] });

    const other = JSON.parse((await http({ port: core.port, path: '/api/v1/directory-bindings/binding-other?limit=1', headers: readHeaders })).body) as {
      nextCursor: string;
    };
    const crossBinding = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/binding-long?limit=1&cursor=${encodeURIComponent(other.nextCursor)}`,
      headers: readHeaders,
    });
    expect(JSON.parse(crossBinding.body).cursorState).toBe('STALE_RESTARTED');

    const decoded = JSON.parse(Buffer.from(currentFirst.nextCursor, 'base64url').toString('utf8')) as [number, number, string];
    const tampered = Buffer.from(JSON.stringify([decoded[0], decoded[1], '9223372036854775807']), 'utf8').toString('base64url');
    const tamperedResponse = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/binding-long?limit=1&cursor=${encodeURIComponent(tampered)}`,
      headers: readHeaders,
    });
    expect(JSON.parse(tamperedResponse.body).cursorState).toBe('STALE_RESTARTED');
  }, 20_000);
});
