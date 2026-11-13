import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import type { HistoryImportOperationResponse } from '../../apps/core/src/adapters/loopback-http/contracts/conversation-history.js';
import type { DirectoryBindingMutationResponse, DirectoryScanResponse } from '../../apps/core/src/adapters/loopback-http/contracts/directory-bindings.js';
import type { PortableArchivePreviewResponse } from '../../apps/core/src/adapters/loopback-http/contracts/portable-archive.js';
import type { BackupCreateResponse } from '../../apps/core/src/adapters/loopback-http/contracts/system.js';
import { SqliteCognitionRepository } from '../../apps/core/src/adapters/sqlite/cognition-repository.js';
import { openControlCenter } from '../../apps/core/src/composition/control-center-launcher.js';
import type { coreRuntimePlatformPolicyFor } from '../../apps/core/src/composition/core-runtime-platform-policy.js';
import type { RunningCore, StartCoreOptions, startCore } from '../../apps/core/src/composition/root.js';
import { exactDataUseScope } from '../../apps/core/src/modules/data-lifecycle/data-lifecycle-contract.js';
import { type ConversationHistoryReader, historyEventContentCut } from '../../apps/core/src/modules/source-evidence/source-conversation-history-contract.js';
import { CODEX_AGENT_TYPE } from '../../apps/core/src/modules/user-control/agent-catalog.js';
import { seedCognitionFixture } from '../../apps/core/src/test-support/cognition-fixture.mjs';
import { loopbackHttp } from '../../apps/core/src/test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../apps/core/src/test-support/isolated-agent-probes.mjs';
import { startJudgmentHttpFixture } from '../../apps/core/src/test-support/judgment-http-fixture.js';
import { commitFileFixture } from '../../apps/core/src/test-support/source-evidence-fixture.js';

const productionStart = (await import('../../apps/core/dist/composition/root.js')).startCore as unknown as typeof startCore;
const productionPlatformPolicy = (await import('../../apps/core/dist/composition/core-runtime-platform-policy.js'))
  .coreRuntimePlatformPolicyFor as unknown as typeof coreRuntimePlatformPolicyFor;

const roots: string[] = [],
  cores: RunningCore[] = [];
const releases: Array<() => void> = [];
test.afterEach(async () => {
  const failures: unknown[] = [];
  for (const release of releases.splice(0)) {
    try {
      release();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const core of cores.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0).reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'durable operation browser cleanup failed');
});
function heldBoundary() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.push(release);
  return { wait, release };
}
async function fixture(page: Page, readers?: readonly ConversationHistoryReader[], runtimePlatformPolicy?: StartCoreOptions['runtimePlatformPolicy']) {
  const f = await startJudgmentHttpFixture(
    roots,
    cores,
    {
      async request() {
        throw new Error('EXTERNAL_NETWORK_FORBIDDEN');
      },
    },
    async () => {
      throw new Error('REMOTE_MODEL_FORBIDDEN');
    },
    fileURLToPath(new URL('../../apps/control-center/dist/', import.meta.url)),
    readers,
    runtimePlatformPolicy,
  );
  f.core.stack.userControl.acknowledgeBookmark();
  f.core.stack.userControl.completeOnboarding('en');
  await page.context().route('**/*', (route) => (new URL(route.request().url()).origin === new URL(f.core.url).origin ? route.continue() : route.abort()));
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const result = await loopbackHttp({ port: f.core.port, path, method: 'POST', headers: f.commandHeaders, body: JSON.stringify(body) });
    expect(result.status, result.body).toBe(200);
    return JSON.parse(result.body) as T;
  };
  const open = async (path: string) => {
    const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
    const url = new URL(opened.openUrl);
    url.pathname = path;
    await page.goto(url.href);
  };
  let currentCore = f.core;
  const restart = async () => {
    await currentCore.close();
    const index = cores.indexOf(currentCore);
    if (index < 0) throw new Error('Restart fixture lost its Core resource owner');
    cores.splice(index, 1);
    currentCore = await productionStart({
      dataDir: f.platform.defaultDataDir(),
      uiDir: fileURLToPath(new URL('../../apps/control-center/dist/', import.meta.url)),
      platform: f.platform,
      port: f.core.port,
      autoOpen: false,
      conversationHistoryReaders: readers,
      runtimePlatformPolicy,
      publicWebTransport: {
        async request() {
          throw new Error('EXTERNAL_NETWORK_FORBIDDEN');
        },
      },
      modelTransport: async () => {
        throw new Error('REMOTE_MODEL_FORBIDDEN');
      },
      ...ISOLATED_AGENT_PROBES,
    });
    cores.push(currentCore);
    return currentCore;
  };
  return { ...f, post, open, restart, root: dirname(f.platform.defaultDataDir()) };
}
async function seedExport(core: RunningCore) {
  const file = await commitFileFixture(core.stack.sourceEvidence, {
    importRequestId: randomUUID(),
    fileOriginId: randomUUID(),
    userId: core.stack.userControl.getState().userId,
    mode: 'IMPORT_ONLY',
    displayName: 'synthetic.md',
    permissionGeneration: 0,
    originalBytes: Buffer.from('Synthetic evidence for an isolated export recovery.'),
    target: null,
    receivedAtMs: Date.now(),
  });
  seedCognitionFixture({
    database: core.stack.db,
    repository: new SqliteCognitionRepository(core.stack.db, core.stack.readModelStore),
    cognitionId: 'recovery-export',
    revisionId: 'recovery-export-revision',
    statement: 'Synthetic export recovery cognition.',
    basisSpanRefs: [{ evidenceSpanId: file.evidenceSpanId, sourceRevisionId: file.sourceRevisionId, sourceId: file.sourceId }],
  });
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
}
// The browser's visibility input is controlled; Core, HTTP, database and owners remain real.
async function visible(page: Page, shown: boolean) {
  await page.evaluate((value) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'visible' : 'hidden') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, shown);
}
async function remountSources(page: Page) {
  await page.locator('nav a[href="/data-privacy"]').click();
  await page.locator('nav a[href="/sources"]').click();
}

async function directoryFixture(page: Page, initiallyArmed = true) {
  const f = await fixture(page);
  const owner = f.core.stack.sourceEvidence.directorySync;
  const gate = heldBoundary();
  const execute = owner.executeClaim.bind(owner);
  let held = false;
  let armed = initiallyArmed;
  owner.executeClaim = async (...args) => {
    if (armed && !held) {
      held = true;
      await gate.wait;
    }
    return execute(...args);
  };
  const bind = async (name: string, fileName = 'synthetic.md') => {
    const rootPath = join(f.root, name);
    mkdirSync(rootPath);
    writeFileSync(join(rootPath, fileName), `Synthetic evidence for ${name}.`);
    return f.post<DirectoryBindingMutationResponse>('/api/v1/directory-bindings', { rootPath, confirm: true });
  };
  return {
    ...f,
    owner,
    gate,
    bind,
    held: () => held,
    arm: () => {
      armed = true;
    },
  };
}

for (const remount of [false, true]) {
  test(`Human export retains the real running owner across remount=${remount}`, async ({ page }) => {
    const f = await fixture(page);
    await seedExport(f.core);
    await f.open('/data-privacy');
    const panel = page.getByTestId('export-panel');
    await expect(panel).toBeVisible();
    await panel.getByRole('textbox', { name: 'Destination path', exact: true }).fill(join(f.root, 'export-destination'));
    await panel.getByRole('button', { name: 'Preview export', exact: true }).click();
    await expect(page.getByTestId('export-preview-summary')).toBeVisible();
    const gate = heldBoundary();
    const originalWait = scheduler.wait;
    let held = false;
    scheduler.wait = async (delay, options) => {
      if (delay === 0 && !held) {
        held = true;
        await gate.wait;
        return;
      }
      return originalWait.call(scheduler, delay, options);
    };
    releases.push(() => {
      scheduler.wait = originalWait;
    });
    await panel.getByRole('button', { name: 'Confirm export', exact: true }).click();
    await expect(page.getByTestId('export-progress')).toBeVisible();
    expect(held).toBe(true);
    expect(f.core.stack.humanReadableExport.status().state).toBe('RUNNING');
    let reads = 0,
      starts = 0,
      cancels = 0;
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path === '/api/v1/exports/current' && request.method() === 'GET') reads += 1;
      if (path === '/api/v1/exports' && request.method() === 'POST') starts += 1;
      if (path === '/api/v1/exports/current/cancel' && request.method() === 'POST') cancels += 1;
    });
    if (remount) {
      await page.locator('nav a[href="/sources"]').click();
      await page.locator('nav a[href="/data-privacy"]').click();
    }
    await expect(page.getByTestId('export-progress')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Cancel export', exact: true })).toBeVisible();
    await expect.poll(() => reads).toBeGreaterThan(0);
    expect(starts).toBe(0);
    const cancelled = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/exports/current/cancel');
    await panel.getByRole('button', { name: 'Cancel export', exact: true }).click();
    expect((await cancelled).status()).toBe(200);
    gate.release();
    await expect.poll(() => f.core.stack.humanReadableExport.status().state).toBe('CANCELLED');
    await expect(page.getByTestId('export-cancelled')).toBeVisible();
    expect(cancels).toBe(1);
    expect(starts).toBe(0);
  });
}

for (const recovery of ['remount', 'visibility', 'restart'] as const) {
  test(`Directory current binding recovers after ${recovery} without another scan`, async ({ page }) => {
    const f = await directoryFixture(page);
    let owner = f.owner;
    const gate = f.gate;
    const created = await f.bind('directory-fixture');
    await expect.poll(f.held).toBe(true);
    await f.open('/sources');
    const row = page.getByTestId('directory-binding-row').filter({ hasText: created.binding.rootPath });
    await expect(row).toBeVisible();
    let reads = 0,
      mutations = 0;
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === `/api/v1/directory-bindings/${created.binding.bindingId}` && url.searchParams.get('limit') === '1') reads += 1;
      if (url.pathname.startsWith('/api/v1/directory-bindings') && request.method() === 'POST') mutations += 1;
    });
    await row.getByRole('button', { name: 'Show entries', exact: true }).click();
    await expect.poll(() => reads).toBeGreaterThan(0);
    if (recovery === 'remount') {
      await remountSources(page);
      const before = reads;
      await row.getByRole('button', { name: 'Show entries', exact: true }).click();
      await expect.poll(() => reads).toBeGreaterThan(before);
    }
    await visible(page, false);
    const beforeRelease = reads;
    gate.release();
    await expect.poll(() => owner.latestScanOperation(created.binding.bindingId)?.state).toBe('COMPLETED');
    expect(reads).toBe(beforeRelease);
    if (recovery === 'restart') {
      owner = (await f.restart()).stack.sourceEvidence.directorySync;
      await f.open('/sources');
      await row.getByRole('button', { name: 'Show entries', exact: true }).click();
    } else await visible(page, true);
    await expect(row.getByTestId('directory-scan-summary')).toContainText('scan completed');
    await expect(row.getByText('synthetic.md', { exact: true })).toBeVisible();
    expect(reads).toBeGreaterThan(beforeRelease);
    expect(mutations).toBe(0);
    expect(owner.latestScanOperation(created.binding.bindingId)?.operationId).toBe(created.scan.operationId);
  });
}

async function historyFixture(page: Page) {
  const gate = heldBoundary();
  let held = false;
  const eventsFor = (key: string) => [
    {
      nativeTurnId: `turn-${key}`,
      eventKind: 'USER_PROMPT_SUBMITTED' as const,
      payload: `Synthetic original user text for ${key}.`,
      occurredAtMs: 1,
      stopCycle: null,
    },
  ];
  const reader: ConversationHistoryReader = {
    readerId: 'recovery-synthetic-reader',
    readerVersion: 1,
    async describeRanges() {
      return {
        ranges: ['range-a', 'range-b'].map((nativeRangeKey) => ({
          nativeRangeKey,
          fidelity: 'ORIGINAL_COMPLETE' as const,
          missingReason: null,
          compressionSource: null,
          estimatedLossNote: null,
          plannedEventCount: 1,
          ...historyEventContentCut(eventsFor(nativeRangeKey)),
        })),
        nextCursor: null,
        complete: true,
      };
    },
    async readRangeEvents(input) {
      held = true;
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          input.signal.removeEventListener('abort', abort);
          reject(input.signal.reason);
        };
        if (input.signal.aborted) {
          abort();
          return;
        }
        input.signal.addEventListener('abort', abort, { once: true });
        void gate.wait.then(() => {
          input.signal.removeEventListener('abort', abort);
          resolve();
        });
      });
      input.signal.throwIfAborted();
      return { events: eventsFor(input.nativeRangeKey), nextCursor: null, complete: true };
    },
  };
  const f = await fixture(page, [reader]);
  const registration = f.core.stack.userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled');
  f.core.stack.dataLifecycle.grantUse({
    useKind: 'CONVERSATION_HISTORY_READ',
    userId: f.core.stack.userControl.getState().userId,
    scope: exactDataUseScope({ agent: registration.agentRegistrationId }),
  });
  const owner = f.core.stack.sourceEvidence.conversationHistory;
  const stream = owner.registerHistoryStream({
    userId: f.core.stack.userControl.getState().userId,
    agentRegistrationId: registration.agentRegistrationId,
    connectorInstallationId: 'recovery-history-installation',
    surfaceId: 'synthetic-history',
    nativeSessionId: 'recovery-native-session',
    readerId: reader.readerId,
    readerVersion: reader.readerVersion,
  });
  await owner.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
  const range = owner.listHistoryRanges(stream.historyStreamId).find((item) => item.nativeRangeKey === 'range-a');
  if (range === undefined) throw new Error('Synthetic history range missing');
  const accepted = await f.post<HistoryImportOperationResponse>(`/api/v1/conversation-history/streams/${stream.historyStreamId}/imports`, {
    historyRangeIds: [range.historyRangeId],
  });
  await expect.poll(() => held).toBe(true);
  return { ...f, gate, owner, range, agentRegistrationId: registration.agentRegistrationId, operationId: accepted.operation.operationId };
}

for (const recovery of ['remount', 'visibility', 'restart'] as const) {
  test(`History selected range recovers after ${recovery} without importing again`, async ({ page }) => {
    const f = await historyFixture(page);
    let owner = f.owner;
    const reads: string[] = [];
    let mutations = 0;
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/api/v1/conversation-history/import-operations/') && request.method() === 'GET') reads.push(path);
      if (path.startsWith('/api/v1/conversation-history/') && request.method() === 'POST') mutations += 1;
    });
    await f.open('/sources');
    const panel = page.getByRole('region', { name: 'Conversation history', exact: true });
    await panel.getByRole('combobox', { name: 'Agent', exact: true }).selectOption(f.agentRegistrationId);
    await expect(panel.getByTestId('history-import-operation')).toContainText('range-a');
    await expect.poll(() => reads.length).toBeGreaterThan(0);
    expect(owner.historyImportOperation(f.operationId)?.state).toBe('RUNNING');
    if (recovery === 'remount') {
      const before = reads.length;
      await remountSources(page);
      await panel.getByRole('combobox', { name: 'Agent', exact: true }).selectOption(f.agentRegistrationId);
      await expect(panel.getByTestId('history-import-operation')).toContainText('range-a');
      await expect.poll(() => reads.length).toBeGreaterThan(before);
    }
    await visible(page, false);
    const beforeRelease = reads.length;
    f.gate.release();
    await expect.poll(() => owner.historyImportOperation(f.operationId)?.state).toBe('COMPLETED');
    expect(reads).toHaveLength(beforeRelease);
    if (recovery === 'restart') {
      owner = (await f.restart()).stack.sourceEvidence.conversationHistory;
      await f.open('/sources');
      await panel.getByRole('combobox', { name: 'Agent', exact: true }).selectOption(f.agentRegistrationId);
    } else await visible(page, true);
    await expect(panel.getByTestId('history-import-operation')).toContainText('1/1');
    expect(reads.length).toBeGreaterThan(beforeRelease);
    expect(reads.every((path) => path === `/api/v1/conversation-history/import-operations/${f.operationId}`)).toBe(true);
    expect(mutations).toBe(0);
    expect(owner.historyImportOperation(f.operationId)?.importedEventCount).toBe(1);
  });
}

test('A restarted export owner reports its current IDLE without replaying or claiming publication', async ({ page }) => {
  const f = await fixture(page);
  await seedExport(f.core);
  await f.open('/data-privacy');
  const panel = page.getByTestId('export-panel');
  await panel.getByRole('textbox', { name: 'Destination path', exact: true }).fill(join(f.root, 'completed-export'));
  await panel.getByRole('button', { name: 'Preview export', exact: true }).click();
  await panel.getByRole('button', { name: 'Confirm export', exact: true }).click();
  await expect(page.getByTestId('export-result')).toBeVisible();
  expect(f.core.stack.humanReadableExport.status().state).toBe('COMPLETED');
  const fresh = await f.restart();
  expect(fresh.stack.humanReadableExport.status()).toEqual({ state: 'IDLE' });
  let mutations = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/v1/exports') && request.method() === 'POST') mutations += 1;
  });
  const current = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/exports/current');
  await f.open('/data-privacy');
  expect((await current).status()).toBe(200);
  await expect(panel.getByRole('button', { name: 'Preview export', exact: true })).toBeEnabled();
  await expect(page.getByTestId('export-result')).toHaveCount(0);
  await expect(page.getByTestId('export-progress')).toHaveCount(0);
  expect(mutations).toBe(0);
});

for (const failureStatus of [404, 503]) {
  test(`History read failure ${failureStatus} recovers without replaying a mutation`, async ({ page }) => {
    const f = await historyFixture(page);
    let allow = false,
      reads = 0,
      mutations = 0;
    await page.route(`**/api/v1/conversation-history/import-operations/${f.operationId}`, async (route) => {
      reads += 1;
      if (allow) await route.continue();
      else
        await route.fulfill({
          status: failureStatus,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: failureStatus === 404 ? 'HISTORY_IMPORT_OPERATION_UNKNOWN' : 'INTERNAL_ERROR' } }),
        });
    });
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/v1/conversation-history/') && request.method() === 'POST') mutations += 1;
    });
    await f.open('/sources');
    const panel = page.getByRole('region', { name: 'Conversation history', exact: true });
    await panel.getByRole('combobox', { name: 'Agent', exact: true }).selectOption(f.agentRegistrationId);
    await expect(panel.getByRole('alert')).toBeVisible();
    if (failureStatus === 404) {
      await page.clock.install();
      await page.clock.runFor(2_000);
      expect(reads).toBe(1);
      allow = true;
      await panel.getByRole('button', { name: 'Check current status', exact: true }).click();
      await page.clock.resume();
    } else allow = true;
    await expect(panel.getByTestId('history-import-operation')).toContainText('range-a');
    await expect(panel.getByRole('alert')).toHaveCount(0);
    f.gate.release();
    await expect.poll(() => f.owner.historyImportOperation(f.operationId)?.state).toBe('COMPLETED');
    await expect(panel.getByTestId('history-import-operation')).toContainText('1/1');
    expect(mutations).toBe(0);
  });
}

test('The real history owner can finish while the sixty-second browser window stays paused', async ({ page }) => {
  const f = await historyFixture(page);
  let reads = 0,
    pendingReads = 0,
    mutations = 0;
  const isReceipt = (url: string) => new URL(url).pathname === `/api/v1/conversation-history/import-operations/${f.operationId}`;
  page.on('request', (request) => {
    if (isReceipt(request.url())) {
      reads += 1;
      pendingReads += 1;
    }
    if (new URL(request.url()).pathname.startsWith('/api/v1/conversation-history/') && request.method() === 'POST') mutations += 1;
  });
  page.on('requestfinished', (request) => {
    if (isReceipt(request.url())) pendingReads -= 1;
  });
  page.on('requestfailed', (request) => {
    if (isReceipt(request.url())) pendingReads -= 1;
  });
  await page.clock.install();
  await f.open('/sources');
  const panel = page.getByRole('region', { name: 'Conversation history', exact: true });
  await panel.getByRole('combobox', { name: 'Agent', exact: true }).selectOption(f.agentRegistrationId);
  await expect(panel.getByTestId('history-import-operation')).toBeVisible();
  for (let elapsed = 0; elapsed < 60_000; elapsed += 2_000) {
    await page.clock.runFor(2_000);
    await expect.poll(() => pendingReads).toBe(0);
    await page.evaluate(() => Promise.resolve());
  }
  await expect(panel.getByTestId('history-observation-paused')).toBeVisible();
  expect(reads).toBeGreaterThan(1);
  expect(reads).toBeLessThan(40);
  const pausedReads = reads;
  await visible(page, false);
  await visible(page, true);
  f.gate.release();
  await expect.poll(() => f.owner.historyImportOperation(f.operationId)?.state).toBe('COMPLETED');
  expect(reads).toBe(pausedReads);
  await expect(panel.getByTestId('history-observation-paused')).toBeVisible();
  await panel.getByRole('button', { name: 'Check current status', exact: true }).click();
  await expect(panel.getByTestId('history-import-operation')).toContainText('1/1');
  expect(reads).toBe(pausedReads + 1);
  expect(mutations).toBe(0);
});

for (const authorizationChanges of [false, true]) {
  test(`Two directory scans preserve current selection with authorizationChanges=${authorizationChanges}`, async ({ page }) => {
    const f = await directoryFixture(page, authorizationChanges);
    let first: DirectoryScanResponse = await f.bind('first-directory', 'first.md');
    if (authorizationChanges) await expect.poll(f.held).toBe(true);
    else await expect.poll(() => f.owner.latestScanOperation(first.binding.bindingId)?.state).toBe('COMPLETED');
    let second: DirectoryScanResponse = await f.bind('second-directory', 'second.md');
    if (!authorizationChanges) {
      await expect.poll(() => f.owner.latestScanOperation(second.binding.bindingId)?.state).toBe('COMPLETED');
      f.arm();
      first = await f.post<DirectoryScanResponse>(`/api/v1/directory-bindings/${first.binding.bindingId}/scans`, { confirm: true });
      await expect.poll(f.held).toBe(true);
      second = await f.post<DirectoryScanResponse>(`/api/v1/directory-bindings/${second.binding.bindingId}/scans`, { confirm: true });
    }
    const reads: string[] = [];
    let mutations = 0;
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/v1/directory-bindings/') && url.searchParams.get('limit') === '1') reads.push(url.pathname);
      if (url.pathname.startsWith('/api/v1/directory-bindings') && request.method() === 'POST') mutations += 1;
    });
    await f.open('/sources');
    const firstRow = page.getByTestId('directory-binding-row').filter({ hasText: first.binding.rootPath });
    const secondRow = page.getByTestId('directory-binding-row').filter({ hasText: second.binding.rootPath });
    await firstRow.getByRole('button', { name: 'Show entries', exact: true }).click();
    await expect.poll(() => reads.filter((path) => path.endsWith(first.binding.bindingId)).length).toBeGreaterThan(0);
    await secondRow.getByRole('button', { name: 'Show entries', exact: true }).click();
    await expect.poll(() => reads.filter((path) => path.endsWith(second.binding.bindingId)).length).toBeGreaterThan(0);
    const firstReads = reads.filter((path) => path.endsWith(first.binding.bindingId)).length;
    f.gate.release();
    await expect.poll(() => f.owner.latestScanOperation(first.binding.bindingId)?.state).toBe(authorizationChanges ? 'REVOKED' : 'COMPLETED');
    await expect.poll(() => f.owner.latestScanOperation(second.binding.bindingId)?.state).toBe('COMPLETED');
    await expect(secondRow.getByTestId('directory-scan-summary')).toContainText('scan completed');
    await expect(secondRow.getByText('second.md', { exact: true })).toBeVisible();
    await expect(firstRow.getByRole('button', { name: 'Show entries', exact: true })).toBeVisible();
    expect(reads.filter((path) => path.endsWith(first.binding.bindingId))).toHaveLength(firstReads);
    expect(mutations).toBe(0);
    expect(f.owner.latestScanOperation(first.binding.bindingId)?.operationId).toBe(first.scan.operationId);
    expect(f.owner.latestScanOperation(second.binding.bindingId)?.operationId).toBe(second.scan.operationId);
    await firstRow.getByRole('button', { name: 'Show entries', exact: true }).click();
    await expect(firstRow.getByTestId('directory-scan-summary')).toContainText(authorizationChanges ? 'scan revoked' : 'scan completed');
    expect(mutations).toBe(0);
  });
}

test('A revoked directory grant produces the owner receipt without a replacement scan', async ({ page }) => {
  const f = await directoryFixture(page);
  const created = await f.bind('revoked-directory');
  await expect.poll(f.held).toBe(true);
  let mutations = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/v1/directory-bindings') && request.method() === 'POST') mutations += 1;
  });
  await f.open('/sources');
  const row = page.getByTestId('directory-binding-row').filter({ hasText: created.binding.rootPath });
  await row.getByRole('button', { name: 'Show entries', exact: true }).click();
  const permissionId = created.binding.grantPermissionId;
  if (permissionId === null) throw new Error('Synthetic directory grant is missing');
  f.core.stack.dataLifecycle.revokeGrant(permissionId);
  f.gate.release();
  await expect.poll(() => f.owner.latestScanOperation(created.binding.bindingId)?.state).toBe('REVOKED');
  await expect(row.getByTestId('directory-scan-summary')).toContainText('scan revoked');
  expect(f.owner.latestScanOperation(created.binding.bindingId)?.operationId).toBe(created.scan.operationId);
  expect(f.owner.latestScanOperation(created.binding.bindingId)?.counts.new).toBe(0);
  expect(mutations).toBe(0);
});

for (const longRoot of [false, true]) {
  test(`A lost binding response recovers its real new scan beyond the first page without replay longRoot=${longRoot}`, async ({ page }) => {
    const f = await fixture(page);
    const owner = f.core.stack.sourceEvidence.directorySync;
    const userId = f.core.stack.userControl.getState().userId;
    for (let index = 0; index < 101; index += 1) {
      const path = join(f.root, `existing-${index}`);
      mkdirSync(path);
      owner.bindDirectory({ userId, rootPath: path });
    }
    const target = longRoot
      ? join(f.root, ...Array.from({ length: 8 }, (_, index) => `segment-${index}-${'x'.repeat(48)}`), 'new-directory')
      : join(f.root, 'new-directory');
    mkdirSync(target, { recursive: true });
    if (longRoot) await page.setViewportSize({ width: 600, height: 800 });
    writeFileSync(join(target, 'synthetic.md'), 'Synthetic content for an uncertain binding response.');
    const canonical = realpathSync.native(target);
    await f.open('/sources');
    await expect(page.getByTestId('directory-binding-row')).toHaveCount(100);
    await page.getByRole('button', { name: 'Show entries', exact: true }).first().click();
    let accepted: DirectoryBindingMutationResponse | null = null;
    let binds = 0,
      scans = 0;
    const lookups: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && path === '/api/v1/directory-bindings/lookup') lookups.push(request.postDataJSON().rootPath);
      if (request.method() === 'POST' && /\/directory-bindings\/.+\/scans$/.test(path)) scans += 1;
    });
    await page.route('**/api/v1/directory-bindings', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      binds += 1;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      accepted = (await response.json()) as DirectoryBindingMutationResponse;
      await route.abort('failed');
    });
    const lookupGate = heldBoundary();
    if (longRoot)
      await page.route('**/api/v1/directory-bindings/lookup', async (route) => {
        const response = await route.fetch();
        await lookupGate.wait;
        await route.fulfill({ response });
      });
    await page.getByRole('textbox', { name: 'Directory path', exact: true }).fill(target);
    await page.getByRole('button', { name: 'Preview directory', exact: true }).click();
    await expect(page.getByTestId('directory-preview')).toBeVisible();
    await page.getByRole('button', { name: 'Authorize and bind', exact: true }).click();
    if (longRoot) {
      const pending = page.getByTestId('directory-binding-unconfirmed');
      await expect(pending).toBeVisible();
      await expect(pending).toContainText(canonical);
      const width = await pending.evaluate((element) => ({ content: element.scrollWidth, box: element.clientWidth }));
      expect(width.content, 'The full legal canonical path wraps within its pending-status panel').toBeLessThanOrEqual(width.box);
      lookupGate.release();
    }
    const selected = page.getByTestId('directory-binding-row').filter({ hasText: canonical });
    await expect(selected.getByRole('button', { name: 'Hide entries', exact: true })).toBeVisible();
    await expect(selected.getByTestId('directory-scan-summary')).toContainText('scan completed');
    await expect(selected.getByTestId('directory-scan-summary')).toContainText('new 1');
    expect(lookups).toEqual([canonical]);
    expect(binds).toBe(1);
    expect(scans).toBe(0);
    expect(accepted).not.toBeNull();
    const committed = accepted as unknown as DirectoryBindingMutationResponse;
    expect(owner.latestScanOperation(committed.binding.bindingId)).toMatchObject({
      operationId: committed.scan.operationId,
      scanGeneration: 1,
      state: 'COMPLETED',
    });
    await expect(page.getByRole('alert').filter({ hasText: /confirm|unknown|request/i })).toBeVisible();
  });
}

function archiveRequests(page: Page) {
  const counts = { reads: 0, previews: 0, starts: 0, cancels: 0 };
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (!path.startsWith('/api/v1/portable-archives/')) return;
    if (request.method() === 'GET') counts.reads += 1;
    else if (path.endsWith('/preview')) counts.previews += 1;
    else if (path.endsWith('/start')) counts.starts += 1;
    else if (path.endsWith('/cancel')) counts.cancels += 1;
  });
  return counts;
}

function onlyPortableOperation(core: RunningCore): string {
  const rows = core.stack.db.all<{ operation_id: string }>('SELECT operation_id FROM dl_portable_archive_operations LIMIT 2');
  expect(rows).toHaveLength(1);
  return rows[0]!.operation_id;
}

test('Portable archive normal preview control cancels one real cut without publishing', async ({ page }) => {
  const f = await fixture(page);
  const counts = archiveRequests(page);
  const destination = join(f.root, 'normal-portable.sappa');
  await f.open('/data-privacy');
  const panel = page.getByTestId('portable-archive-panel');
  await panel.getByLabel('Archive destination path', { exact: true }).fill(destination);
  await panel.getByRole('button', { name: 'Create archive preview', exact: true }).click();
  await expect(panel.getByTestId('portable-archive-preview')).toContainText('SAPPA01 v1');
  const operationId = onlyPortableOperation(f.core);
  await panel.getByRole('button', { name: 'Cancel archive', exact: true }).click();
  await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was cancelled; no file was published.');
  expect(f.core.stack.portableArchive.status({ userId: f.core.stack.userControl.getState().userId, operationId })?.state).toBe('CANCELLED');
  expect(counts).toMatchObject({ previews: 1, starts: 0, cancels: 1 });
  expect(existsSync(destination)).toBe(false);
});

test('Portable archive restores a real preparing cut across visibility and remount, then publishes the same operation', async ({ page }) => {
  test.setTimeout(60_000);
  const gate = heldBoundary();
  const native = productionPlatformPolicy(process.platform === 'win32' ? 'windows' : 'macos');
  let captured = false;
  const policy: NonNullable<StartCoreOptions['runtimePlatformPolicy']> = {
    ...native,
    portableArchive: {
      ...native.portableArchive,
      snapshot: {
        ...native.portableArchive.snapshot,
        capture: async (input) => {
          await native.portableArchive.snapshot.capture(input);
          captured = true;
          await gate.wait;
        },
      },
    },
  };
  const f = await fixture(page, undefined, policy);
  const counts = archiveRequests(page);
  // Only scheduling is held after the real native SQLite snapshot completes.
  const preview = f.post<PortableArchivePreviewResponse>('/api/v1/portable-archives/preview', {});
  const settled = preview.then(
    (value) => ({ value, error: null }),
    (error: unknown) => ({ value: null, error }),
  );
  try {
    await expect.poll(() => captured).toBe(true);
    const operationId = onlyPortableOperation(f.core);
    const userId = f.core.stack.userControl.getState().userId;
    expect(f.core.stack.portableArchive.status({ userId, operationId })?.state).toBe('PREPARING_CUT');
    await f.open('/data-privacy');
    const panel = page.getByTestId('portable-archive-panel');
    await expect(panel.getByTestId('portable-archive-waiting')).toContainText('Preparing the frozen cut');
    await expect(panel.getByTestId('portable-archive-recovered-facts')).toContainText(operationId);
    await visible(page, false);
    const hiddenReads = counts.reads;
    await page.waitForTimeout(650);
    expect(counts.reads).toBe(hiddenReads);
    expect(f.core.stack.portableArchive.status({ userId, operationId })?.state).toBe('PREPARING_CUT');
    await visible(page, true);
    await expect.poll(() => counts.reads).toBeGreaterThan(hiddenReads);
    await page.locator('nav a[href="/sources"]').click();
    await page.locator('nav a[href="/data-privacy"]').click();
    await expect(panel.getByTestId('portable-archive-waiting')).toContainText('Preparing the frozen cut');
    await expect(panel.getByTestId('portable-archive-recovered-facts')).toContainText(operationId);
    expect(counts).toMatchObject({ previews: 0, starts: 0, cancels: 0 });
    gate.release();
    const completedPreview = await settled;
    expect(completedPreview.error).toBeNull();
    expect(completedPreview.value?.preview.operationId).toBe(operationId);
    await expect(panel.getByTestId('portable-archive-preview')).toBeVisible();
    await expect(panel.getByTestId('portable-archive-recovered-facts')).toContainText(completedPreview.value!.preview.cutDigest);
    const destination = join(f.root, 'recovered-portable.sappa');
    await panel.getByLabel('Archive destination path', { exact: true }).fill(destination);
    await panel.getByTestId('portable-archive-preview').getByLabel('Archive passphrase', { exact: true }).fill('isolated portable recovery passphrase');
    await panel.getByRole('button', { name: 'Create encrypted archive', exact: true }).click();
    await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was verified and published.', { timeout: 15_000 });
    const bytes = readFileSync(destination);
    expect(f.core.stack.portableArchive.status({ userId, operationId })).toMatchObject({
      state: 'COMPLETED',
      archive: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
    });
    const restarted = await f.restart();
    await f.open('/data-privacy');
    await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was verified and published.');
    await expect(panel.getByTestId('portable-archive-recovered-facts')).toContainText(operationId);
    expect(onlyPortableOperation(restarted)).toBe(operationId);
    expect(counts).toMatchObject({ previews: 0, starts: 1, cancels: 0 });
  } finally {
    gate.release();
    const result = await settled;
    if (result.error !== null) throw result.error;
  }
});

test('Portable archive reads a lost preview response and an unexpired cut after Core restart without repeating preview', async ({ page }) => {
  test.setTimeout(60_000);
  const f = await fixture(page);
  const counts = archiveRequests(page);
  let accepted: PortableArchivePreviewResponse | null = null;
  await page.route(
    '**/api/v1/portable-archives/preview',
    async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      accepted = (await response.json()) as PortableArchivePreviewResponse;
      await route.abort('failed');
    },
    { times: 1 },
  );
  await f.open('/data-privacy');
  const panel = page.getByTestId('portable-archive-panel');
  const destination = join(f.root, 'unknown-portable.sappa');
  await panel.getByLabel('Archive destination path', { exact: true }).fill(destination);
  await panel.getByRole('button', { name: 'Create archive preview', exact: true }).click();
  await expect(panel.getByTestId('portable-archive-recovered-facts')).toBeVisible();
  const operationId = onlyPortableOperation(f.core);
  expect(accepted).not.toBeNull();
  expect((accepted as unknown as PortableArchivePreviewResponse).preview.operationId).toBe(operationId);
  await expect(panel.getByTestId('portable-archive-reconciliation')).toContainText('The request outcome is unknown');
  expect(counts).toMatchObject({ previews: 1, starts: 0, cancels: 0 });
  const restarted = await f.restart();
  await f.open('/data-privacy');
  await expect(panel.getByTestId('portable-archive-preview')).toBeVisible();
  await expect(panel.getByTestId('portable-archive-recovered-facts')).toContainText(operationId);
  expect(restarted.stack.portableArchive.status({ userId: restarted.stack.userControl.getState().userId, operationId })?.state).toBe('CUT_READY');
  await panel.getByRole('button', { name: 'Cancel archive', exact: true }).click();
  await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was cancelled; no file was published.');
  expect(counts).toMatchObject({ previews: 1, starts: 0, cancels: 1 });
  expect(existsSync(destination)).toBe(false);
});

test('Portable archive checks a newer current cut after an unknown preview first reads an old receipt', async ({ page }) => {
  test.setTimeout(60_000);
  const f = await fixture(page);
  const counts = archiveRequests(page);
  const old = await f.post<PortableArchivePreviewResponse>('/api/v1/portable-archives/preview', {});
  await f.post(`/api/v1/portable-archives/${old.preview.operationId}/cancel`, {});
  await f.open('/data-privacy');
  const panel = page.getByTestId('portable-archive-panel');
  await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was cancelled; no file was published.');
  await panel.getByRole('button', { name: 'Create another archive', exact: true }).click();
  const destination = join(f.root, 'later-current.sappa');
  await panel.getByLabel('Archive destination path', { exact: true }).fill(destination);
  await page.route('**/api/v1/portable-archives/preview', (route) => route.abort('failed'));
  await panel.getByRole('button', { name: 'Create archive preview', exact: true }).click();
  await expect(panel.getByTestId('portable-archive-reconciliation')).toBeVisible();
  await expect(panel.getByTestId('portable-archive-recovered-facts')).toContainText(old.preview.operationId);
  // Another explicit producer now creates a real cut; the unknown browser attempt cannot be attributed to either receipt.
  const newer = await f.post<PortableArchivePreviewResponse>('/api/v1/portable-archives/preview', {});
  await panel.getByRole('button', { name: 'Check archive status', exact: true }).click();
  await expect(panel.getByTestId('portable-archive-recovered-facts')).toContainText(newer.preview.operationId);
  await expect(panel.getByTestId('portable-archive-reconciliation')).toBeVisible();
  expect(counts).toMatchObject({ previews: 1, starts: 0, cancels: 0 });
  const previewForm = panel.getByTestId('portable-archive-preview');
  await previewForm.getByLabel('Archive passphrase', { exact: true }).fill('explicit later current passphrase');
  await visible(page, false);
  await visible(page, true);
  await expect(previewForm.getByLabel('Archive passphrase', { exact: true })).toHaveValue('explicit later current passphrase');
  await previewForm.getByRole('button', { name: 'Create encrypted archive', exact: true }).click();
  await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was verified and published.', { timeout: 15_000 });
  const userId = f.core.stack.userControl.getState().userId;
  const bytes = readFileSync(destination);
  expect(f.core.stack.portableArchive.status({ userId, operationId: newer.preview.operationId })).toMatchObject({
    state: 'COMPLETED',
    archive: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
  });
  expect(f.core.stack.portableArchive.status({ userId, operationId: old.preview.operationId })).toMatchObject({ state: 'CANCELLED' });
  await f.post<PortableArchivePreviewResponse>('/api/v1/portable-archives/preview', {});
  await visible(page, false);
  await visible(page, true);
  await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was verified and published.');
  await expect(panel.getByTestId('portable-archive-recovered-facts')).toContainText(newer.preview.operationId);
  expect(counts).toMatchObject({ previews: 1, starts: 1, cancels: 0 });
});

test('Portable archive remount keeps a real failed publication distinct from success and preserves an occupied destination', async ({ page }) => {
  const f = await fixture(page);
  const counts = archiveRequests(page);
  const destination = join(f.root, 'occupied.sappa');
  writeFileSync(destination, 'synthetic occupied destination');
  await f.open('/data-privacy');
  const panel = page.getByTestId('portable-archive-panel');
  await panel.getByLabel('Archive destination path', { exact: true }).fill(destination);
  await panel.getByRole('button', { name: 'Create archive preview', exact: true }).click();
  await expect(panel.getByTestId('portable-archive-preview')).toBeVisible();
  const operationId = onlyPortableOperation(f.core);
  await panel.getByTestId('portable-archive-preview').getByLabel('Archive passphrase', { exact: true }).fill('isolated failed publication passphrase');
  await panel.getByRole('button', { name: 'Create encrypted archive', exact: true }).click();
  await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive did not complete');
  await page.locator('nav a[href="/sources"]').click();
  await page.locator('nav a[href="/data-privacy"]').click();
  await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive did not complete');
  await expect(panel.getByTestId('portable-archive-recovered-facts')).toContainText(operationId);
  expect(f.core.stack.portableArchive.status({ userId: f.core.stack.userControl.getState().userId, operationId })).toMatchObject({
    state: 'FAILED',
    archive: null,
  });
  expect(readFileSync(destination, 'utf8')).toBe('synthetic occupied destination');
  expect(counts).toMatchObject({ previews: 1, starts: 1, cancels: 0 });
});

function backupRequests(page: Page) {
  const counts = { creates: 0, restores: 0, reads: 0 };
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/v1/backup/create' && request.method() === 'POST') counts.creates += 1;
    if (path === '/api/v1/backup/restore' && request.method() === 'POST') counts.restores += 1;
    if (path === '/api/v1/backup/status' && request.method() === 'GET') counts.reads += 1;
  });
  return counts;
}

test('B3 backup observes the real snapshot across hidden and remounted panels without issuing another command', async ({ page }) => {
  const gate = heldBoundary();
  const native = productionPlatformPolicy(process.platform === 'win32' ? 'windows' : 'macos');
  let armed = false;
  let captured = false;
  const f = await fixture(page, undefined, {
    ...native,
    database: {
      ...native.database,
      backupSnapshot: async (input) => {
        await native.database.backupSnapshot(input);
        if (armed) {
          captured = true;
          await gate.wait;
        }
      },
    },
  });
  const counts = backupRequests(page);
  armed = true;
  const command = f.post<BackupCreateResponse>('/api/v1/backup/create', {});
  const settled = command.then(
    (value) => ({ value, error: null }),
    (error: unknown) => ({ value: null, error }),
  );
  try {
    await expect.poll(() => captured).toBe(true);
    await f.open('/data-privacy');
    const panel = page.getByTestId('backup-restore-panel');
    await expect(panel.locator('progress')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Create backup', exact: true })).toBeDisabled();
    await visible(page, false);
    const hiddenReads = counts.reads;
    await page.waitForTimeout(650);
    expect(counts.reads).toBe(hiddenReads);
    await visible(page, true);
    await expect.poll(() => counts.reads).toBeGreaterThan(hiddenReads);
    await page.locator('nav a[href="/sources"]').click();
    await page.locator('nav a[href="/data-privacy"]').click();
    await expect(panel.locator('progress')).toBeVisible();
    gate.release();
    const result = await settled;
    expect(result.error).toBeNull();
    expect(readFileSync(result.value!.path).length).toBe(result.value!.sizeBytes);
    await expect(panel.locator('progress')).toBeHidden();
    await expect(panel).not.toContainText('Backup created:');
    expect(counts).toMatchObject({ creates: 0, restores: 0 });
    await f.restart();
    await f.open('/data-privacy');
    await expect(panel.getByRole('button', { name: 'Check backup progress', exact: true })).toBeEnabled();
    await expect(panel.locator('progress')).toBeHidden();
    await expect(panel).not.toContainText('Backup created:');
    expect(counts).toMatchObject({ creates: 0, restores: 0 });
  } finally {
    gate.release();
    const result = await settled;
    if (result.error !== null) throw result.error;
  }
});

test('B3 backup keeps a lost real create response unknown through IDLE and remount without replay', async ({ page }) => {
  const f = await fixture(page);
  const counts = backupRequests(page);
  let created: BackupCreateResponse | null = null;
  await page.route('**/api/v1/backup/create', async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    created = (await response.json()) as BackupCreateResponse;
    await route.abort('failed');
  });
  await f.open('/data-privacy');
  const panel = page.getByTestId('backup-restore-panel');
  await panel.getByRole('button', { name: 'Create backup', exact: true }).click();
  await expect(panel.locator(':scope > [role="alert"]')).toContainText('command outcome is unknown');
  expect(created).not.toBeNull();
  expect(existsSync((created as unknown as BackupCreateResponse).path)).toBe(true);
  await expect(panel.getByRole('button', { name: 'Check backup progress', exact: true })).toBeEnabled();
  await panel.getByRole('button', { name: 'Check backup progress', exact: true }).click();
  await expect(panel.locator(':scope > [role="alert"]')).toContainText('command outcome is unknown');
  await expect(panel).not.toContainText('Backup created:');
  await page.locator('nav a[href="/sources"]').click();
  await page.locator('nav a[href="/data-privacy"]').click();
  await expect(panel.getByRole('button', { name: 'Check backup progress', exact: true })).toBeEnabled();
  await expect(panel).not.toContainText('Backup created:');
  expect(counts).toMatchObject({ creates: 1, restores: 0 });
});

for (const remount of [false, true]) {
  test(`B3 backup completes real restore and refreshes the restored session after ${remount ? 'remount' : 'visibility'}`, async ({ page }) => {
    const f = await fixture(page);
    const backup = await f.post<BackupCreateResponse>('/api/v1/backup/create', {});
    const gate = heldBoundary();
    const owner = f.core.stack.portableArchive;
    const prepare = owner.prepareForDatabaseReplacement.bind(owner);
    let prepared = false;
    owner.prepareForDatabaseReplacement = async (now) => {
      await prepare(now);
      prepared = true;
      await gate.wait;
    };
    const counts = backupRequests(page);
    await f.open('/data-privacy');
    const panel = page.getByTestId('backup-restore-panel');
    await panel.getByLabel('Backup file path (.sapbk)').fill(backup.path);
    await panel.getByRole('button', { name: 'Restore from backup', exact: true }).click();
    await panel.getByRole('button', { name: 'Confirm restore', exact: true }).click();
    try {
      await expect.poll(() => prepared).toBe(true);
      await expect(panel.locator('progress')).toBeVisible();
      if (remount) {
        await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
        await page.locator('nav a[href="/sources"]').click();
        await page.locator('nav a[href="/data-privacy"]').click();
      } else {
        await visible(page, false);
        const hiddenReads = counts.reads;
        await page.waitForTimeout(650);
        expect(counts.reads).toBe(hiddenReads);
        await visible(page, true);
      }
      await expect(panel.locator('progress')).toBeVisible();
      gate.release();
      await expect(panel.getByText('Restore complete.', { exact: true })).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Check backup progress', exact: true })).toBeEnabled();
      expect(counts).toMatchObject({ creates: 0, restores: 1 });
      await expect(panel.locator('progress')).toBeHidden();
    } finally {
      gate.release();
    }
  });
}
