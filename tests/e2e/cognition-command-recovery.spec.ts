import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { RunningCore } from '../../apps/core/src/composition/root.js';
import { openControlCenter } from '../../apps/core/src/composition/control-center-launcher.js';
import { SqliteCognitionRepository } from '../../apps/core/src/adapters/sqlite/cognition-repository.js';
import { seedCognitionFixture } from '../../apps/core/src/test-support/cognition-fixture.mjs';
import { startJudgmentHttpFixture } from '../../apps/core/src/test-support/judgment-http-fixture.js';
import { loopbackHttp } from '../../apps/core/src/test-support/core-start-fixture.js';
import { commitFileFixture } from '../../apps/core/src/test-support/source-evidence-fixture.js';

const roots: string[] = [],
  cores: RunningCore[] = [],
  releases: Array<() => void> = [];
const forwards: Array<Promise<unknown>> = [];
test.afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(forwards.splice(0));
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function fixture(page: Page) {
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
  );
  const { core } = f;
  core.stack.userControl.acknowledgeBookmark();
  core.stack.userControl.completeOnboarding('en');
  const file = await commitFileFixture(core.stack.sourceEvidence, {
    importRequestId: randomUUID(),
    fileOriginId: randomUUID(),
    userId: core.stack.userControl.getState().userId,
    mode: 'IMPORT_ONLY',
    displayName: 'synthetic.md',
    permissionGeneration: 0,
    originalBytes: Buffer.from('Synthetic evidence for an explicitly corrected cognition.'),
    target: null,
    receivedAtMs: Date.now(),
  });
  const repository = new SqliteCognitionRepository(core.stack.db, core.stack.readModelStore);
  seedCognitionFixture({
    database: core.stack.db,
    repository,
    cognitionId: 'recovery-cognition',
    revisionId: 'recovery-revision',
    statement: 'Original synthetic statement.',
    basisSpanRefs: [{ evidenceSpanId: file.evidenceSpanId, sourceRevisionId: file.sourceRevisionId, sourceId: file.sourceId }],
  });
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO', remoteAttemptBudget: 0 });
  await page.context().route('**/*', (route) => (new URL(route.request().url()).origin === new URL(core.url).origin ? route.continue() : route.abort()));
  const open = async () => {
    const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
    const url = new URL(opened.openUrl);
    url.pathname = '/hive';
    url.search = '?inspect=cognition&cognitionId=recovery-cognition';
    await page.goto(url.href);
  };
  return { ...f, repository, open, file };
}

for (const fault of ['none', 'dropped-before', 'response-lost', 'late-first'] as const) {
  for (const optIn of [false, true]) {
    test(`Cognition frozen replay ${fault}, opt-in=${optIn}`, async ({ page }) => {
      const f = await fixture(page);
      const posts: Array<Record<string, unknown>> = [],
        receipts: number[] = [];
      let release = () => {},
        arrived = Promise.resolve();
      if (fault === 'late-first') {
        let signalArrival!: () => void;
        arrived = new Promise<void>((resolve) => {
          signalArrival = resolve;
        });
        const waiting = new Promise<void>((resolve) => {
          release = resolve;
        });
        releases.push(release);
        const submit = f.core.stack.commandRouter.submitBrowserCommand.bind(f.core.stack.commandRouter);
        let first = true;
        f.core.stack.commandRouter.submitBrowserCommand = async (input) => {
          if (first) {
            first = false;
            signalArrival();
            await waiting;
          }
          return submit(input);
        };
      }
      page.on('response', (response) => {
        if (!response.url().includes('/cognition-command-receipts/')) return;
        receipts.push(response.status());
        if (response.status() === 404) release();
      });
      await page.route('**/api/v1/cognition-commands', async (route) => {
        posts.push(route.request().postDataJSON() as Record<string, unknown>);
        if (posts.length !== 1 || fault === 'none') return route.continue();
        if (fault === 'dropped-before') return route.abort('failed');
        if (fault === 'response-lost') {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          return route.abort('failed');
        }
        const forwarding = route.fetch({ timeout: 10_000 });
        void forwarding.catch(() => {});
        forwards.push(forwarding);
        await arrived;
        return route.abort('failed');
      });
      await f.open();
      await page.getByRole('button', { name: 'Correct', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Correct cognition', exact: true });
      await dialog.getByRole('textbox', { name: 'Corrected statement', exact: true }).fill('Corrected synthetic statement.');
      if (optIn) await dialog.getByRole('checkbox').check();
      await dialog.getByRole('button', { name: 'Confirm action', exact: true }).click();
      const saved = () =>
        f.core.stack.db.get<{ command_id: string; use_for_evolution: number; final_result: string }>(
          'SELECT command_id, use_for_evolution, final_result FROM cg_explicit_commands WHERE target_cognition_id = ?',
          'recovery-cognition',
        );
      await expect.poll(() => saved()?.final_result).toBe('SAVED');
      expect(saved()!.use_for_evolution).toBe(optIn ? 1 : 0);
      await expect(page.getByText('Corrected synthetic statement.', { exact: true }).first()).toBeVisible();
      expect(posts).toHaveLength(fault === 'dropped-before' || fault === 'late-first' ? 2 : 1);
      expect(posts[0]).toMatchObject({ expectedRevisionId: 'recovery-revision', useForEvolution: optIn });
      if (posts.length === 2) {
        expect(receipts).toContain(404);
        expect(posts[1]).toEqual(posts[0]);
      }
      if (fault === 'response-lost') await expect.poll(() => receipts).toContain(200);
      await expect(dialog).toHaveCount(0);
      if (fault === 'late-first') await Promise.all(forwards);
      const identity = f.core.stack.cognition.readEvolutionCorrectionIdentity(saved()!.command_id);
      if (optIn) expect(identity).toMatchObject({ cognitionId: 'recovery-cognition', previousRevisionId: 'recovery-revision' });
      else expect(identity).toBeNull();
      f.core.stack.evolution.scanFeedback(Date.now());
      expect(f.core.stack.db.get('SELECT count(*) AS n FROM ev_signals')).toEqual({ n: optIn ? 1 : 0 });
      expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_explicit_commands')).toEqual({ n: 1 });
      expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_revisions')).toEqual({ n: 2 });
      expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
    });
  }
}

async function refreshChangedSession(page: Page, previousWatermark: number) {
  const sessionResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/session');
  const detailResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/cognitions/recovery-cognition');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect((await (await sessionResponse).json()).readModels.hive.ownerWatermark).toBeGreaterThan(previousWatermark);
  await (await detailResponse).finished();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test('Cognition CAS conflict refreshes detail, retains draft and opt-in, and requires a new click and key', async ({ page }) => {
  const f = await fixture(page);
  const posts: Array<Record<string, unknown>> = [];
  await page.route('**/api/v1/cognition-commands', async (route) => {
    posts.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.continue();
  });
  const initialSession = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/session');
  await f.open();
  const initialWatermark = (await (await initialSession).json()).readModels.hive.ownerWatermark;
  await page.getByRole('button', { name: 'Correct', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Correct cognition', exact: true });
  await dialog.getByRole('textbox').fill('My retained correction.');
  await dialog.getByRole('checkbox').check();
  const moved = await loopbackHttp({
    port: f.core.port,
    path: '/api/v1/cognition-commands',
    method: 'POST',
    headers: f.commandHeaders,
    body: JSON.stringify({
      operation: 'CORRECT',
      commandText: 'Concurrent valid correction.',
      cognitionId: 'recovery-cognition',
      expectedRevisionId: 'recovery-revision',
      idempotencyKey: randomUUID(),
    }),
  });
  expect(moved.status, moved.body).toBe(200);
  expect(JSON.parse(moved.body).finalResult).toBe('SAVED');
  const movedRevision = f.repository.getCurrentHead('recovery-cognition')!.revisionId;
  await dialog.getByRole('button', { name: 'Confirm action', exact: true }).click();
  await expect(page.getByText('Concurrent valid correction.', { exact: true }).first()).toBeVisible();
  await refreshChangedSession(page, initialWatermark);
  await expect(dialog.getByRole('textbox')).toHaveValue('My retained correction.');
  await expect(dialog.getByRole('checkbox')).toBeChecked();
  expect(posts).toHaveLength(1);
  expect(f.repository.getCurrentHead('recovery-cognition')!.revisionId).toBe(movedRevision);
  expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_explicit_commands WHERE final_result = ?', 'CONFLICT_RETRY_REQUIRED')).toEqual({ n: 1 });
  await dialog.getByRole('button', { name: 'Confirm action', exact: true }).click();
  await expect(page.getByText('My retained correction.', { exact: true }).first()).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[0]!.expectedRevisionId).toBe('recovery-revision');
  expect(posts[1]!.expectedRevisionId).toBe(movedRevision);
  expect(posts[1]!.idempotencyKey).not.toBe(posts[0]!.idempotencyKey);
  expect(posts[1]!.useForEvolution).toBe(true);
  expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_revisions')).toEqual({ n: 3 });
  f.core.stack.evolution.scanFeedback(Date.now());
  expect(f.core.stack.db.get('SELECT count(*) AS n FROM ev_signals')).toEqual({ n: 1 });
});

test('Cognition replay 409 observes the original receipt without applying the rejected FORGET to this cognition', async ({ page }) => {
  const f = await fixture(page);
  seedCognitionFixture({
    database: f.core.stack.db,
    repository: f.repository,
    cognitionId: 'other-cognition',
    revisionId: 'other-revision',
    statement: 'Other original statement.',
    basisSpanRefs: [{ evidenceSpanId: f.file.evidenceSpanId, sourceRevisionId: f.file.sourceRevisionId, sourceId: f.file.sourceId }],
  });
  let postCount = 0;
  const receipts: number[] = [];
  page.on('response', (response) => {
    if (response.url().includes('/cognition-command-receipts/')) receipts.push(response.status());
  });
  await page.route('**/api/v1/cognition-commands', async (route) => {
    postCount += 1;
    expect(postCount).toBe(1);
    const original = await route.fetch({
      postData: {
        ...route.request().postDataJSON(),
        operation: 'CORRECT',
        commandText: 'Other corrected statement.',
        cognitionId: 'other-cognition',
        expectedRevisionId: 'other-revision',
        useForEvolution: false,
      },
    });
    expect(original.status()).toBe(200);
    expect((await original.json()).finalResult).toBe('SAVED');
    await route.continue();
  });
  const initialSession = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/session');
  await f.open();
  const initialWatermark = (await (await initialSession).json()).readModels.hive.ownerWatermark;
  await page.getByRole('button', { name: 'Forget', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Forget this cognition', exact: true });
  await dialog.getByRole('button', { name: 'Confirm forget', exact: true }).click();
  await expect(page.getByText('This is the original command result.', { exact: false })).toBeVisible();
  await refreshChangedSession(page, initialWatermark);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Confirm forget', exact: true })).toBeEnabled();
  await expect(page.getByText('Original synthetic statement.', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('This cognition was withdrawn;', { exact: false })).toHaveCount(0);
  expect(receipts).toContain(200);
  expect(postCount).toBe(1);
  expect(f.repository.getCurrentHead('recovery-cognition')!.revisionId).toBe('recovery-revision');
  expect(f.repository.getCurrentHead('other-cognition')!.statement).toBe('Other corrected statement.');
  expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_explicit_commands')).toEqual({ n: 1 });
  expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
});
