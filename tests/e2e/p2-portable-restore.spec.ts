import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { SqliteCognitionRepository } from '../../apps/core/dist/adapters/sqlite/cognition-repository.js';
import { openControlCenter } from '../../apps/core/dist/composition/control-center-launcher.js';
import { coreRuntimePlatformPolicyFor } from '../../apps/core/dist/composition/core-runtime-platform-policy.js';
import type { ActivePair } from '../../apps/core/dist/composition/installation-lifecycle-contract.js';
import { startCore, type RunningCore } from '../../apps/core/dist/composition/root.js';
import { applyStableLauncherTransition } from '../../apps/core/dist/composition/stable-launcher-store.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../../apps/core/dist/platform/platform-adapter.js';
import { ReadModelStore } from '../../apps/core/dist/support/read-models/read-model-store.js';
import { urlHttp } from '../../apps/core/src/test-support/core-start-fixture.js';
import { acquireE2EInstalledCore } from './installed-core-lifecycle.mjs';
import { freePort } from './process-message';

const PASSPHRASE = 'portable restore browser passphrase';
const UI_BUILD = resolve('apps/control-center/dist');
const E2E_RUNTIME_PLATFORM_POLICY = coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform);
const ISOLATED_AGENT_PROBES = {
  codexProbe: {
    probeCodex: async () => ({
      cli: { version: null, error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    }),
  },
  codexPluginProbe: {
    probeCodexPlugin: async () => ({
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: null,
    }),
  },
  claudeCodeProbe: {
    probeClaudeCode: async () => ({
      cli: { version: null, error: null },
      installationId: null,
      installationIdError: null,
    }),
  },
  claudeCodeHookProbe: {
    probeClaudeCodeHooks: async () => ({ configured: false, definitionDigest: null, error: null }),
  },
  openCodeProbe: {
    probeOpenCode: async () => ({
      cli: { version: null, error: null },
      installationId: null,
      installationIdError: null,
    }),
  },
  openCodePluginProbe: {
    probeOpenCodePlugin: async () => ({ configured: false, definitionDigest: null, error: null }),
  },
  hermesProbe: {
    probeHermes: async () => ({ cli: { version: null, error: null }, installationId: null, installationIdError: null }),
  },
  hermesPluginProbe: {
    probeHermesPlugin: async () => ({ configured: false, definitionDigest: null, damaged: false, error: null }),
  },
  clineProbe: {
    probeCline: async () => ({ cli: { version: null, error: null }, installationId: null, installationIdError: null }),
  },
  clinePluginProbe: { probeClinePlugin: async () => ({ configured: false, definitionDigest: null, error: null }) },
  openClawProbe: {
    probeOpenClaw: async () => ({
      cli: { version: null, error: null },
      installationId: null,
      installationIdError: null,
    }),
  },
  openClawPluginProbe: {
    probeOpenClawPlugin: async () => ({ configured: false, definitionDigest: null, error: null }),
  },
};

const delay = (milliseconds: number): Promise<void> => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));

async function createSourceArchive(root: string): Promise<{ archivePath: string; userId: string; sourceId: string }> {
  const dataDir = join(root, 'source');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const source = await startCore({
    ...ISOLATED_AGENT_PROBES,
    dataDir,
    uiDir: UI_BUILD,
    port: await freePort(),
    platform: new FakePlatformAdapter(dataDir),
    runtimePlatformPolicy: E2E_RUNTIME_PLATFORM_POLICY,
    autoOpen: false,
  });
  try {
    source.stack.userControl.acknowledgeBookmark();
    const archivedUser = source.stack.userControl.completeOnboarding('en');
    const prepared = await source.stack.sourceEvidence.prepareFileIngestion({
      importRequestId: 'portable-restore-e2e-import',
      fileOriginId: 'portable-restore-e2e-origin',
      userId: archivedUser.userId,
      mode: 'IMPORT_ONLY',
      displayName: 'portable-restore-evidence.md',
      fileName: 'portable-restore-evidence.md',
      declaredMimeType: 'text/markdown',
      permissionGeneration: 0,
      originalBytes: Buffer.from('portable restore e2e evidence', 'utf8'),
      target: null,
      receivedAtMs: 5,
    });
    const committed = source.stack.sourceEvidence.commitPreparedFile(prepared);
    source.stack.db.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, source_id, source_revision_id, request_id_fingerprint,
         target_span_refs_json, context_span_refs_json, observed_deletion_generation,
         processor_version, priority, subject_key, window_plan_json, created_at_ms
       ) VALUES ('portable-restore-trigger', 'EXPLICIT_COMMAND', NULL, NULL, NULL, '[]', '[]', 0, 'e2e', 1, NULL, NULL, 6)`,
    );
    source.stack.db.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, priority,
         created_at_ms, updated_at_ms, terminal_at_ms
       ) VALUES ('portable-restore-operation', 'portable-restore-trigger', 'completed', 'sha256:portable-restore-e2e', 1, 6, 6, 6)`,
    );
    new SqliteCognitionRepository(source.stack.db, new ReadModelStore(source.stack.db)).insertCognitionWithFirstRevision({
      cognitionId: 'portable-restore-cognition',
      revisionId: 'portable-restore-revision',
      statement: 'Portable restore preserves cognition provenance.',
      type: 'WorldClaim',
      applicability: {
        summary: 'portable restore e2e',
        activities: [],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'SOURCE_ASSERTED_UNVERIFIED',
      createdByOperationId: 'portable-restore-operation',
      basisSpanRefs: [
        {
          evidenceSpanId: committed.evidenceSpanId,
          sourceRevisionId: committed.sourceRevisionId,
          sourceId: committed.sourceId,
          ordinal: 0,
        },
      ],
      createdAtMs: 7,
    });
    const nowMs = Date.now();
    const preview = await source.stack.portableArchive.createPreview({
      userId: archivedUser.userId,
      nowMs,
      expiresAtMs: nowMs + 60_000,
    });
    const archivePath = join(root, 'source.sappa');
    await source.stack.portableArchive.start({
      userId: archivedUser.userId,
      operationId: preview.operationId,
      passphrase: PASSPHRASE,
      destinationPath: archivePath,
      nowMs: nowMs + 1,
    });
    const deadline = Date.now() + 60_000;
    for (;;) {
      const status = source.stack.portableArchive.status({
        userId: archivedUser.userId,
        operationId: preview.operationId,
      });
      if (status?.state === 'COMPLETED') break;
      if (status === null || ['FAILED', 'CANCELLED', 'EXPIRED'].includes(status.state)) {
        throw new Error(`portable source archive failed: ${status?.failureCode ?? 'missing operation'}`);
      }
      if (Date.now() >= deadline) throw new Error('portable source archive did not complete within 60 seconds');
      await delay(25);
    }
    return { archivePath, userId: archivedUser.userId, sourceId: committed.sourceId };
  } finally {
    await source.close();
  }
}

async function createEmptyLifecycleTarget(root: string) {
  const installationRoot = join(root, 'installation');
  const credentials = new InMemorySecureCredentialStore();
  const installed = await acquireE2EInstalledCore({
    installationRoot,
    requestedPort: await freePort(),
    credentials,
  });
  return {
    ...installed,
    credentials,
    platformAdapter: new FakePlatformAdapter(installed.dataDir, credentials),
  };
}

test('restores a real fresh installation through session UI and lifecycle activation', async ({ page }) => {
  test.setTimeout(180_000);
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p2-06d-e2e-'));
  const running = new Set<RunningCore>();
  let lifecycle: Awaited<ReturnType<typeof createEmptyLifecycleTarget>> | null = null;
  try {
    const source = await createSourceArchive(root);
    lifecycle = await createEmptyLifecycleTarget(root);
    const target = lifecycle;
    const start = (pair: ActivePair) =>
      startCore({
        ...ISOLATED_AGENT_PROBES,
        platform: target.platformAdapter,
        runtimePlatformPolicy: E2E_RUNTIME_PLATFORM_POLICY,
        autoOpen: false,
        lifecycle: { ...target.lifecycle, pair },
      });

    const oldPair = target.lifecycle.pair;
    const oldCore = await start(oldPair);
    running.add(oldCore);
    const opened = await openControlCenter({ runtimeRoot: join(target.layout.controlRoot, 'runtime') }, target.platformAdapter);
    await page.goto(opened.openUrl);
    const restore = page.getByTestId('portable-restore-form');
    await expect(restore.getByRole('heading', { name: 'Restore from a portable archive', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '我知道了，继续 / Got it, continue', exact: true })).toBeVisible();
    const bootstrapUser = oldCore.stack.userControl.getState();
    expect(bootstrapUser).toMatchObject({ locale: null, onboardingStep: 'bookmark' });
    const oldSessionToken = await page.evaluate(() => localStorage.getItem('sapilume.web-session.v1'));
    expect(oldSessionToken).not.toBeNull();

    await restore.getByLabel('Archive file path', { exact: true }).fill(source.archivePath);
    await restore.getByLabel('Archive passphrase', { exact: true }).fill(PASSPHRASE);
    await restore.getByRole('button', { name: 'Authenticate and preview restore', exact: true }).click();
    const facts = restore.getByTestId('portable-restore-facts');
    await expect(facts).toBeVisible();
    await expect(facts).toContainText('The temporary bootstrap user will be replaced by the archive user.');
    expect(oldCore.stack.userControl.getState()).toEqual(bootstrapUser);

    const cancelResponse = page.waitForResponse((response) => response.url().endsWith('/cancel'));
    await restore.getByRole('button', { name: 'Choose another archive', exact: true }).click();
    expect((await cancelResponse).status()).toBe(200);
    await expect(facts).not.toBeVisible();
    expect(oldCore.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM dl_portable_restore_operations')?.count).toBe(0);

    await restore.getByLabel('Archive file path', { exact: true }).fill(source.archivePath);
    await restore.getByLabel('Archive passphrase', { exact: true }).fill(PASSPHRASE);
    await restore.getByRole('button', { name: 'Authenticate and preview restore', exact: true }).click();
    await expect(restore.getByTestId('portable-restore-facts')).toBeVisible();
    expect(oldCore.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM dl_portable_restore_operations')?.count).toBe(1);

    await restore.getByLabel('Enter the archive passphrase again to confirm', { exact: true }).fill(PASSPHRASE);
    const responsePromise = page.waitForResponse((response) => response.url().endsWith('/confirm'));
    await restore.getByRole('button', { name: 'Restore and restart', exact: true }).click();
    const response = await responsePromise;
    expect(response.status(), await response.text()).toBe(202);
    await expect(restore.getByTestId('portable-restore-accepted')).toContainText('Sapilume is restarting');
    await oldCore.close();
    running.delete(oldCore);

    const prepared = target.store.read();
    expect(prepared?.coordinatorPayload.currentOperation).toMatchObject({
      kind: 'PORTABLE_RESTORE_ACTIVATION',
      phasePayload: { phase: 'PREPARED' },
    });
    const targetPair = prepared?.launcherControl.launcherView?.targetPair;
    if (targetPair === undefined) throw new Error('portable restore target pair was not prepared');
    const transition = (name: 'ADVANCE_PREPARED' | 'ACTIVATE_TARGET' | 'WRITE_TARGET_INTENT', attemptId?: string): void => {
      const current = target.store.read();
      if (current === null) throw new Error('installation lifecycle store disappeared');
      target.store.compareAndSwap(current.launcherControl.storeRevision, target.lifecycle.baton, (value) => ({
        ...value,
        launcherControl: applyStableLauncherTransition({
          control: value.launcherControl,
          transition: name,
          nowMs: Date.now(),
          ...(attemptId === undefined ? {} : { attemptId }),
        }),
      }));
    };
    transition('ADVANCE_PREPARED');
    transition('ACTIVATE_TARGET');
    const launchAttemptToken = randomUUID();
    transition('WRITE_TARGET_INTENT', launchAttemptToken);

    const newCore = await start(targetPair);
    running.add(newCore);
    const completed = target.store.read();
    expect(completed?.launcherControl).toMatchObject({
      applicationBarrier: { mode: 'OPEN' },
      operationControl: null,
      installationState: { mode: 'ACTIVE', activePair: { pairId: targetPair.pairId } },
    });
    expect(completed?.coordinatorPayload).toMatchObject({ currentOperation: null });
    expect(completed?.coordinatorPayload.terminalReceipts.at(-1)).toMatchObject({
      outcome: 'COMPLETED',
      summaryCode: 'PORTABLE_RESTORE_COMPLETED',
    });
    expect(newCore.stack.userControl.getState()).toMatchObject({
      userId: source.userId,
      locale: 'en',
      onboardingStep: 'done',
    });
    expect(newCore.stack.userControl.getState().userId).not.toBe(bootstrapUser.userId);
    expect(newCore.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM dl_portable_restore_operations')?.count).toBe(0);
    expect(newCore.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_sources WHERE source_id = ?', source.sourceId)?.count).toBe(1);
    expect(
      newCore.stack.db.get<{ current_revision_id: string }>(`SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = 'portable-restore-cognition'`)
        ?.current_revision_id,
    ).toBe('portable-restore-revision');
    expect(existsSync(oldPair.dataDir)).toBe(false);

    const canonicalSessionUrl = new URL('/api/v1/session', newCore.url);
    const sessionTransportUrl = new URL(canonicalSessionUrl);
    if (process.platform === 'win32') sessionTransportUrl.hostname = '127.0.0.1';
    const staleSession = await urlHttp('GET', sessionTransportUrl.href, {
      host: canonicalSessionUrl.host,
      origin: canonicalSessionUrl.origin,
      'x-sapilume-web-session': oldSessionToken!,
    });
    expect(staleSession.status).toBe(401);
    const reopened = await openControlCenter({ runtimeRoot: join(target.layout.controlRoot, 'runtime') }, target.platformAdapter);
    await page.goto(reopened.openUrl);
    await expect(page.locator('[data-garden-hero]')).toBeVisible();
  } finally {
    await Promise.allSettled([...running].map((core) => core.close()));
    if (lifecycle?.lifecycle.baton.isHeld()) lifecycle.release();
    rmSync(root, { recursive: true, force: true });
  }
});
