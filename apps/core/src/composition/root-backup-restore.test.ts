import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteWebSessionRepository } from '../adapters/sqlite/web-session-repository.js';
import { CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { freePort, loopbackUrlHttp as http, PLUGIN_NOT_INSTALLED_PROBE } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { openControlCenter } from './control-center-launcher.js';
import { baselineCoreRuntimePlatformPolicy, type CoreRuntimePlatformPolicy, windowsCoreRuntimePlatformPolicy } from './core-runtime-platform-policy.js';
import type { CoreStack } from './core-stack.js';
import { CoreStackStartupFailure } from './core-stack-contract.js';
import { type RunningCore, type StartCoreOptions, startCore as startProductionCore } from './root.js';
import { BaselineCoreRuntimeComposition } from './running-core-lifecycle.js';
import { requireWindowsRunningCoreShutdown } from './windows-core-runtime-composition.js';

const tempDirs: string[] = [];
const running: RunningCore[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of running.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const directory of tempDirs.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'online backup/restore fixture cleanup failed');
});

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-backup-e2e-'));
  tempDirs.push(dir);
  if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(dir, true);
  return dir;
}

interface BrowserSession {
  base: string;
  headers: Record<string, string>;
}

async function bootstrapBrowserSession(dataDir: string, platform: FakePlatformAdapter): Promise<BrowserSession> {
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const canonical = new URL(opened.canonicalUrl);
  const openUrl = new URL(opened.openUrl);
  const ticket = new URLSearchParams(openUrl.hash.slice(1)).get('sapilume-bootstrap');
  if (!ticket) {
    throw new Error('missing test ticket');
  }
  const bootstrap = await http(
    'POST',
    `http://127.0.0.1:${canonical.port}/api/v1/session/bootstrap`,
    {
      host: canonical.host,
      origin: canonical.origin,
      'content-type': 'application/json',
    },
    JSON.stringify({ ticket }),
  );
  if (bootstrap.status !== 200) {
    throw new Error(`browser bootstrap failed (${bootstrap.status}): ${bootstrap.body}`);
  }
  const bootstrapBody = JSON.parse(bootstrap.body) as {
    sessionToken: string;
    csrfToken: string;
  };
  return {
    base: `http://127.0.0.1:${canonical.port}`,
    headers: {
      host: canonical.host,
      origin: canonical.origin,
      'x-sapilume-web-session': bootstrapBody.sessionToken,
      'x-sapilume-csrf': bootstrapBody.csrfToken,
      'content-type': 'application/json',
    },
  };
}

async function startTestCore(dataDir: string, platform: FakePlatformAdapter, runtimePlatformPolicy?: CoreRuntimePlatformPolicy): Promise<RunningCore> {
  const core = await startProductionCore({
    ...ISOLATED_AGENT_PROBES,
    dataDir,
    platform,
    runtimePlatformPolicy,
    port: await freePort(),
    autoOpen: false,
  });
  running.push(core);
  return core;
}

it.skipIf(process.platform === 'win32').each(['precommit', 'precommit-no-current', 'committed', 'committed-sidecars'] as const)(
  'runs real startup recovery before opening SQLite for %s',
  async (shape) => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const first = await startTestCore(dataDir, platform);
    first.stack.db.run("UPDATE uc_users SET locale='zh'");
    await first.close();
    const current = join(dataDir, 'sapilume.db');
    const old = `${current}${shape.startsWith('precommit') ? '.pre-restore' : '.pre-restore-committed'}`;
    renameSync(current, old);
    if (shape !== 'precommit-no-current') {
      cpSync(old, current);
      const candidate = openDatabase(current, 1_000);
      try {
        candidate.run("UPDATE uc_users SET locale='en'");
        candidate.checkpointWriteAheadLog();
      } finally {
        candidate.close();
      }
    }
    if (shape === 'committed-sidecars') {
      rmSync(old);
      writeFileSync(`${old}-wal`, 'retired residue');
    }
    const second = await startTestCore(dataDir, platform);
    expect(second.stack.db.pragmaValue('quick_check')).toBe('ok');
    expect(second.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(second.stack.db.get('SELECT locale FROM uc_users')).toEqual({ locale: shape.startsWith('precommit') ? 'zh' : 'en' });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(`${old}-wal`)).toBe(false);
    await second.close();
  },
);

function startCore(options: StartCoreOptions = {}): Promise<RunningCore> {
  return startProductionCore({
    ...ISOLATED_AGENT_PROBES,
    ...options,
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function restoredBrowserSession(session: BrowserSession, body: unknown): BrowserSession {
  const restored = body as { session: { sessionToken: string; csrfToken: string } };
  return {
    base: session.base,
    headers: {
      ...session.headers,
      'x-sapilume-web-session': restored.session.sessionToken,
      'x-sapilume-csrf': restored.session.csrfToken,
    },
  };
}

async function importFileViaApi(session: BrowserSession, importRequestId: string, fileName: string, content: string): Promise<string> {
  const boundary = `sapilume-${importRequestId}`;
  const body = Buffer.from(
    `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="importRequestId"\r\n\r\n' +
      `${importRequestId}\r\n` +
      `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="mode"\r\n\r\n' +
      'IMPORT_ONLY\r\n' +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
      'Content-Type: text/plain\r\n\r\n' +
      `${content}\r\n` +
      `--${boundary}--\r\n`,
    'utf8',
  );
  const response = await http(
    'POST',
    `${session.base}/api/v1/sources/files`,
    {
      ...session.headers,
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(body.length),
    },
    body,
  );
  expect(response.status).toBe(200);
  return (JSON.parse(response.body) as { sourceId: string }).sourceId;
}

async function sourceStatus(session: BrowserSession, sourceId: string): Promise<number> {
  return (await http('GET', `${session.base}/api/v1/sources/${sourceId}`, session.headers)).status;
}

describe('online backup/restore through the loopback API', () => {
  it.each(['session issuance', 'response validation'] as const)('reports the committed fact when %s fails after publication', async (fault) => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await startTestCore(dataDir, platform);
    const session = await bootstrapBrowserSession(dataDir, platform);
    const archivedSource = await importFileViaApi(session, 'archived-source', 'archived.txt', 'This archived source survives publication.');
    const created = await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');
    expect(created.status, created.body).toBe(200);
    const backup = JSON.parse(created.body) as { path: string };
    const laterSource = await importFileViaApi(session, 'later-source', 'later.txt', 'This later source is removed by the restore.');
    const originalIssue = SqliteWebSessionRepository.prototype.issue;
    const issue = vi.spyOn(SqliteWebSessionRepository.prototype, 'issue').mockImplementationOnce(function (this: SqliteWebSessionRepository) {
      if (fault === 'session issuance') throw new Error('injected post-commit session failure');
      return { ...originalIssue.call(this), csrfToken: '' };
    });
    const response = await http('POST', `${session.base}/api/v1/backup/restore`, session.headers, JSON.stringify({ path: backup.path }));
    expect(response.status, response.body).toBe(500);
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'RESTORE_COMMITTED_COMPLETION_FAILED' } });
    expect(issue).toHaveBeenCalledOnce();
    issue.mockRestore();
    const nextSession = await bootstrapBrowserSession(dataDir, platform);
    expect(await sourceStatus(nextSession, archivedSource)).toBe(200);
    expect(await sourceStatus(nextSession, laterSource)).toBe(404);
    expect(await sourceStatus(session, archivedSource)).toBe(401);
    expect(existsSync(join(dataDir, 'sapilume.db.pre-restore'))).toBe(false);
    expect(existsSync(join(dataDir, 'sapilume.db.pre-restore-committed'))).toBe(false);
    expect(existsSync(backup.path)).toBe(true);
  });

  it('restores global Source state under a running core and rotates the browser session', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const core = await startTestCore(dataDir, platform);
    const session = await bootstrapBrowserSession(dataDir, platform);

    const initialProgress = await http('GET', `${session.base}/api/v1/backup/status`, session.headers);
    expect(initialProgress.status).toBe(200);
    expect(JSON.parse(initialProgress.body)).toEqual({ state: 'IDLE' });

    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    const feedbackRun = core.stack.agentRuntime.ensureNativeRun({
      turnId: 'backup-feedback-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'backup-feedback-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'backup-feedback-session',
      nativeTurnId: 'backup-feedback-native-turn',
    }).record;
    const feedback = core.stack.runFeedback.record({
      userId: core.stack.userControl.getState().userId,
      runId: feedbackRun.runId,
      exposureId: null,
      commandId: '91b3e5a7-b904-45cd-9edb-810a366acffd',
      text: 'This feedback and its Run link must survive SAPBK02 restore.',
    });
    const beforeBackup = await importFileViaApi(session, 'before-backup-import', 'before.txt', 'This source belongs to the authenticated global backup.');
    const created = await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');
    expect(created.status).toBe(200);
    const backup = JSON.parse(created.body) as { path: string; sizeBytes: number };
    expect(backup.path.endsWith('.sapbk')).toBe(true);
    expect(JSON.parse(created.body)).toMatchObject({ supportWarning: null });

    // State diverges after the backup: this Source exists only in the live DB.
    const afterBackup = await importFileViaApi(session, 'after-backup-import', 'after.txt', 'This source must disappear when the older archive is restored.');
    expect(await sourceStatus(session, beforeBackup)).toBe(200);
    expect(await sourceStatus(session, afterBackup)).toBe(200);

    const portablePreview = await http('POST', `${session.base}/api/v1/portable-archives/preview`, session.headers, '{}');
    expect(portablePreview.status).toBe(200);
    const portableOperationId = (JSON.parse(portablePreview.body) as { preview: { operationId: string } }).preview.operationId;
    const portableScratch = join(dataDir, '.sapilume-portable-scratch', portableOperationId);
    expect(existsSync(portableScratch)).toBe(true);

    const restored = await http('POST', `${session.base}/api/v1/backup/restore`, session.headers, JSON.stringify({ path: backup.path }));
    expect(restored.status, restored.body).toBe(200);
    const restoreBody = JSON.parse(restored.body) as {
      restored: true;
      cleanupPending: boolean;
      backup: { inventory: { sources: number } };
      session: { sessionToken: string; csrfToken: string };
    };
    expect(restoreBody.backup.inventory.sources).toBe(2);
    expect(restoreBody.cleanupPending).toBe(false);
    expect(existsSync(portableScratch)).toBe(false);

    // Archive session credentials never become current authority. Publication
    // invalidates the old session and returns a fresh explicit bearer/CSRF pair.
    expect((await http('GET', `${session.base}/api/v1/session`, session.headers)).status).toBe(401);
    const restoredSession = restoredBrowserSession(session, restoreBody);
    expect(await sourceStatus(restoredSession, beforeBackup)).toBe(200);
    expect(await sourceStatus(restoredSession, feedback.sourceId)).toBe(200);
    expect(await sourceStatus(restoredSession, afterBackup)).toBe(404);
    expect(core.stack.agentRuntime.inspectRun(feedbackRun.runId)).toMatchObject({
      run: { state: 'ENDED', closeReason: 'RESTORE' },
      facts: [expect.objectContaining({ kind: 'USER_FEEDBACK', sourceId: feedback.sourceId, evidenceSpanId: feedback.evidenceSpanId })],
    });
    expect(core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [feedback.evidenceSpanId] }).spans).toEqual([
      expect.objectContaining({ quote: 'This feedback and its Run link must survive SAPBK02 restore.' }),
    ]);

    // Restore closes the old SQLite handle. Every browser-owned read port
    // must be rebound to the adopted stack, not only the session/project
    // owners that this test exercised above.
    const cognitionList = await http('GET', `${session.base}/api/v1/cognitions?limit=1`, restoredSession.headers);
    expect(cognitionList.status).toBe(200);
    expect(JSON.parse(cognitionList.body)).toMatchObject({ rows: [] });

    // The rollback copy is removed only after the adopted stack is validated;
    // a successful publication does not leave a second live database behind.
    expect(existsSync(join(dataDir, 'sapilume.db.pre-restore'))).toBe(false);

    // The core keeps serving: a new command lands in the restored database.
    const postRestore = await importFileViaApi(
      restoredSession,
      'post-restore-import',
      'post.txt',
      'The adopted owner stack remains writable after publication.',
    );
    expect(await sourceStatus(restoredSession, postRestore)).toBe(200);
  });

  it('a failed restore keeps the current state fully intact', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await startTestCore(dataDir, platform);
    const session = await bootstrapBrowserSession(dataDir, platform);
    const stableSource = await importFileViaApi(session, 'stable-import', 'stable.txt', 'A failed restore must not change this current Source.');
    // Create a backup first so the machine holds a backup key at all.
    await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');

    const corrupt = join(makeDataDir(), 'corrupt.sapbk');
    writeFileSync(corrupt, readFileSync(join(dataDir, 'sapilume.db')));

    const response = await http('POST', `${session.base}/api/v1/backup/restore`, session.headers, JSON.stringify({ path: corrupt }));
    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({
      error: { code: 'BACKUP_ARCHIVE_INVALID' },
    });
    expect(await sourceStatus(session, stableSource)).toBe(200);
  });

  it.runIf(process.platform === 'win32')(
    'rebuilds the previous owner stack when the final WAL checkpoint blocks the switch',
    async () => {
      const dataDir = makeDataDir();
      const platform = new FakePlatformAdapter(dataDir);
      const core = await startTestCore(dataDir, platform, windowsCoreRuntimePlatformPolicy);
      const stackBeforeBlockedSwitch = core.stack;
      const session = await bootstrapBrowserSession(dataDir, platform);
      const beforeBackup = await importFileViaApi(
        session,
        'checkpoint-stable-import',
        'stable.txt',
        'The current owner stack must survive a blocked restore switch.',
      );
      const created = await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');
      expect(created.status, created.body).toBe(200);
      const backup = JSON.parse(created.body) as { path: string };

      const reader = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
      try {
        reader.exec('BEGIN');
        reader.get('SELECT count(*) FROM se_sources');
        const afterReader = await importFileViaApi(
          session,
          'checkpoint-late-import',
          'late.txt',
          'This write creates WAL frames after the external reader snapshot.',
        );

        const restored = await http('POST', `${session.base}/api/v1/backup/restore`, session.headers, JSON.stringify({ path: backup.path }));
        expect(restored.status, restored.body).toBe(500);
        expect(JSON.parse(restored.body)).toMatchObject({
          error: { code: 'RESTORE_SWITCH_FAILED' },
        });

        reader.exec('ROLLBACK');
        // A failed final TRUNCATE may close only the quiesced handle and reopen
        // the unchanged file. Serving through the retired stack is not recovery:
        // its child owners have already closed.
        expect(core.stack).not.toBe(stackBeforeBlockedSwitch);
        expect(stackBeforeBlockedSwitch.db.isOpen).toBe(false);
        expect(core.stack.db.isOpen).toBe(true);
        expect(await sourceStatus(session, beforeBackup)).toBe(200);
        expect(await sourceStatus(session, afterReader)).toBe(200);
        const postFailure = await importFileViaApi(
          session,
          'checkpoint-post-failure-import',
          'post-failure.txt',
          'The rebuilt owner stack accepts new work after the failed switch.',
        );
        expect(await sourceStatus(session, postFailure)).toBe(200);
      } finally {
        if (reader.isOpen) {
          try {
            reader.exec('ROLLBACK');
          } catch {
            // The transaction was already released after the expected failure.
          }
          reader.close();
        }
      }
    },
    10_000,
  );

  it.runIf(process.platform === 'win32')(
    'fails closed without rebuilding while an old child owner is unsettled',
    async () => {
      const dataDir = makeDataDir();
      const platform = new FakePlatformAdapter(dataDir);
      const core = await startTestCore(dataDir, platform, windowsCoreRuntimePlatformPolicy);
      const shutdown = requireWindowsRunningCoreShutdown(core);
      const previousStack = core.stack;
      const session = await bootstrapBrowserSession(dataDir, platform);
      const stableSource = await importFileViaApi(
        session,
        'child-close-stable-import',
        'stable.txt',
        'The previous database must reopen after a child close reports failure.',
      );
      const created = await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');
      expect(created.status, created.body).toBe(200);
      const backup = JSON.parse(created.body) as { path: string };
      expect(await sourceStatus(session, stableSource)).toBe(200);
      const closeContext = previousStack.context.close.bind(previousStack.context);
      const contextFailure = new Error('CONTEXT_CLOSE_FAILED_BEFORE_SETTLEMENT');
      const close = vi.spyOn(previousStack.context, 'close').mockRejectedValueOnce(contextFailure).mockImplementation(closeContext);
      try {
        const restored = await http('POST', `${session.base}/api/v1/backup/restore`, session.headers, JSON.stringify({ path: backup.path }));
        expect(restored.status, restored.body).toBe(500);
        expect(JSON.parse(restored.body)).toMatchObject({ error: { code: 'RESTORE_SWITCH_FAILED' } });
        expect(core.stack).toBe(previousStack);
        await expect(shutdown.closed).resolves.toBeUndefined();
        expect(close).toHaveBeenCalledTimes(2);
        expect(previousStack.db.isOpen).toBe(false);
      } finally {
        close.mockRestore();
      }
    },
    10_000,
  );

  it('fails closed on baseline restore when a child owner cannot retire', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const core = await startTestCore(dataDir, platform);
    const previousStack = core.stack;
    const session = await bootstrapBrowserSession(dataDir, platform);
    const created = await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');
    expect(created.status, created.body).toBe(200);
    const backup = JSON.parse(created.body) as { path: string };
    const closeContext = previousStack.context.close.bind(previousStack.context);
    const close = vi.spyOn(previousStack.context, 'close').mockRejectedValueOnce(new Error('CONTEXT_RETIREMENT_FAILED')).mockImplementation(closeContext);
    const start = vi.spyOn(previousStack, 'startBackgroundWork');
    try {
      const restored = await http('POST', `${session.base}/api/v1/backup/restore`, session.headers, JSON.stringify({ path: backup.path }));
      expect(restored.status, restored.body).toBe(500);
      expect(JSON.parse(restored.body)).toMatchObject({ error: { code: 'RESTORE_SWITCH_FAILED' } });
      expect(core.stack).toBe(previousStack);
      expect(start).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(previousStack.db.isOpen).toBe(false));
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      close.mockRestore();
      start.mockRestore();
    }
  }, 10_000);

  it('retains a failed restore candidate until its children close before recovering the prior database', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    let failedCandidate: CoreStack | null = null;
    let retired = false;
    const policy: CoreRuntimePlatformPolicy = {
      ...baselineCoreRuntimePlatformPolicy,
      createComposition: (input) =>
        new BaselineCoreRuntimeComposition({
          ...input,
          buildStack: (database) => {
            const candidate = input.buildStack(database);
            if (failedCandidate !== null) return candidate;
            failedCandidate = candidate;
            const close = candidate.closeForDatabaseReplacement.bind(candidate);
            vi.spyOn(candidate, 'closeForDatabaseReplacement')
              .mockRejectedValueOnce(new Error('CANDIDATE_CHILD_BUSY'))
              .mockImplementation(async () => {
                await close();
                retired = true;
              });
            throw new CoreStackStartupFailure(candidate, new Error('CANDIDATE_START_FAILED'));
          },
        }),
    };
    const core = await startTestCore(dataDir, platform, policy);
    const session = await bootstrapBrowserSession(dataDir, platform);
    const created = await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');
    expect(created.status, created.body).toBe(200);
    const backup = JSON.parse(created.body) as { path: string };
    const restored = await http('POST', `${session.base}/api/v1/backup/restore`, session.headers, JSON.stringify({ path: backup.path }));
    expect(restored.status, restored.body).toBe(500);
    expect(JSON.parse(restored.body)).toMatchObject({ error: { code: 'RESTORE_SWITCH_FAILED' } });
    await core.close();
    expect(retired).toBe(true);
    expect(failedCandidate).not.toBeNull();
    // The previous file remains recoverable; no fallback is booted alongside a live candidate.
    expect(existsSync(join(dataDir, 'sapilume.db.pre-restore'))).toBe(true);
  }, 10_000);

  it('reports a completed backup plus a durable warning when its support log fails', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await startTestCore(dataDir, platform);
    const session = await bootstrapBrowserSession(dataDir, platform);
    const database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    try {
      database.exec(
        `CREATE TRIGGER reject_backup_activity
         BEFORE INSERT ON app_activity_log
         WHEN NEW.kind = 'BACKUP_CREATED'
         BEGIN SELECT RAISE(ABORT, 'backup activity rejected'); END`,
      );
    } finally {
      database.close();
    }

    const destinationDir = makeDataDir();
    const firstPath = join(destinationDir, 'warning-first.sapbk');
    const created = await http('POST', `${session.base}/api/v1/backup/create`, session.headers, JSON.stringify({ destinationPath: firstPath }));
    expect(created.status).toBe(200);
    expect(JSON.parse(created.body)).toMatchObject({
      path: firstPath,
      supportWarning: 'ACTIVITY_LOG_WRITE_FAILED',
    });
    expect(existsSync(firstPath)).toBe(true);

    const warnedSession = await http('GET', `${session.base}/api/v1/session`, session.headers);
    expect(warnedSession.status).toBe(200);
    expect(
      (
        JSON.parse(warnedSession.body) as {
          needsAttention: { issues: Array<{ code: string }> };
        }
      ).needsAttention.issues,
    ).toContainEqual(expect.objectContaining({ code: 'ACTIVITY_LOG_WRITE_FAILED' }));

    const repairedDatabase = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    try {
      repairedDatabase.exec('DROP TRIGGER reject_backup_activity');
    } finally {
      repairedDatabase.close();
    }
    const second = await http(
      'POST',
      `${session.base}/api/v1/backup/create`,
      session.headers,
      JSON.stringify({ destinationPath: join(destinationDir, 'warning-second.sapbk') }),
    );
    expect(second.status).toBe(200);
    expect(JSON.parse(second.body)).toMatchObject({ supportWarning: null });
    const recoveredSession = await http('GET', `${session.base}/api/v1/session`, session.headers);
    expect(
      (
        JSON.parse(recoveredSession.body) as {
          needsAttention: { issues: Array<{ code: string }> };
        }
      ).needsAttention.issues,
    ).not.toContainEqual(expect.objectContaining({ code: 'ACTIVITY_LOG_WRITE_FAILED' }));
  });

  it('waits for an in-flight database request before switching and queues later requests', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    let blockProbe = false;
    const probeStarted = deferred();
    const releaseProbe = deferred();
    const exclusiveRequested = deferred();
    const admissionGate = new ApplicationAdmissionGate(true, () => exclusiveRequested.resolve());
    const core = await startCore({
      admissionGate,
      codexProbe: {
        probeCodex: async () => {
          if (blockProbe) {
            probeStarted.resolve();
            await releaseProbe.promise;
          }
          return {
            cli: { version: null, error: null },
            desktop: { version: null, error: null },
            ideExtensionDetected: false,
            ideExtensionError: null,
            codexInstallationId: null,
            codexInstallationIdError: null,
          };
        },
      },
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const session = await bootstrapBrowserSession(dataDir, platform);
    const stableSource = await importFileViaApi(
      session,
      'quiescence-import',
      'stable.txt',
      'Restore must wait for the active probe before publishing this Source.',
    );
    const created = await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');
    const backup = JSON.parse(created.body) as { path: string };

    blockProbe = true;
    let reprobe: ReturnType<typeof http> | undefined;
    let restore: ReturnType<typeof http> | undefined;
    let queuedRead: ReturnType<typeof http> | undefined;
    let waitingTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      reprobe = http('POST', `${session.base}/api/v1/agents/reprobe`, session.headers, '{}');
      void reprobe.catch(() => undefined);
      await probeStarted.promise;
      restore = http('POST', `${session.base}/api/v1/backup/restore`, session.headers, JSON.stringify({ path: backup.path }));
      void restore.catch(() => undefined);
      await exclusiveRequested.promise;
      queuedRead = http('GET', `${session.base}/api/v1/session`, session.headers);
      void queuedRead.catch(() => undefined);

      const early = await Promise.race([
        Promise.all([restore, queuedRead]).then(() => 'settled' as const),
        new Promise<'waiting'>((resolve) => {
          waitingTimer = setTimeout(() => resolve('waiting'), 50);
        }),
      ]);
      expect(early).toBe('waiting');
    } finally {
      if (process.platform === 'win32') clearTimeout(waitingTimer);
      blockProbe = false;
      releaseProbe.resolve();
      await Promise.allSettled([reprobe, restore, queuedRead].filter((pending) => pending !== undefined));
    }
    expect((await reprobe).status).toBe(200);
    const restored = await restore;
    expect(restored.status, restored.body).toBe(200);
    // The read entered after the restore request. It resumes only after
    // publication, at which point the old browser session is intentionally stale.
    expect((await queuedRead).status).toBe(401);
    const restoredSession = restoredBrowserSession(session, JSON.parse(restored.body));
    expect(await sourceStatus(restoredSession, stableSource)).toBe(200);
  });

  it('maps typed failures to safe error codes', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await startTestCore(dataDir, platform);
    const session = await bootstrapBrowserSession(dataDir, platform);

    // Missing key: no backup ever created on this machine.
    const missingKey = await http(
      'POST',
      `${session.base}/api/v1/backup/restore`,
      session.headers,
      JSON.stringify({ path: join(makeDataDir(), 'absent.sapbk') }),
    );
    // The path does not exist, so the path check fires before the key check.
    expect(missingKey.status).toBe(400);
    expect(JSON.parse(missingKey.body)).toMatchObject({
      error: { code: 'BACKUP_PATH_INVALID' },
    });

    // Create a backup (generates the key), then restore with a foreign archive.
    const created = await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');
    const backup = JSON.parse(created.body) as { path: string };
    const foreignBytes = readFileSync(backup.path);
    foreignBytes[10] = (foreignBytes[10] as number) ^ 0xff; // inside the nonce → auth failure
    const foreignPath = join(makeDataDir(), 'foreign.sapbk');
    writeFileSync(foreignPath, foreignBytes);
    const tampered = await http('POST', `${session.base}/api/v1/backup/restore`, session.headers, JSON.stringify({ path: foreignPath }));
    expect(tampered.status).toBe(400);
    expect(JSON.parse(tampered.body)).toMatchObject({
      error: { code: 'BACKUP_ARCHIVE_INVALID' },
    });
  });

  it('rejects unauthenticated browser calls to both routes', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const core = await startTestCore(dataDir, platform);
    const canonical = new URL(core.url);
    const response = await http(
      'POST',
      `http://127.0.0.1:${canonical.port}/api/v1/backup/create`,
      { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
      '{}',
    );
    expect(response.status).toBe(401);
  });
});
