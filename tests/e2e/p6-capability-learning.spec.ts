import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { openControlCenter } from '../../apps/core/dist/composition/control-center-launcher.js';
import type { RunningCore } from '../../apps/core/src/composition/root';
import { startCapabilityLearningHttpFixture } from '../../apps/core/src/test-support/capability-learning-http-fixture';
import { expectLayoutIntegrity, expectNoSeriousAccessibilityViolations } from './control-center-fixture';

const roots: string[] = [];
const cores: RunningCore[] = [];
test.afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('Workshop learns through the real model port and QuickJS, shows an unqualified preview, and refreshes without another invocation', async ({ page }) => {
  test.setTimeout(60_000);
  const f = await startCapabilityLearningHttpFixture(roots, cores, undefined, resolve('apps/control-center/dist'));
  f.core.stack.userControl.acknowledgeBookmark();
  f.core.stack.userControl.completeOnboarding('en');
  const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
  const url = new URL(opened.openUrl);
  url.pathname = '/workshop';
  await page.goto(url.href);
  const panel = page.getByRole('region', { name: 'Problem analysis', exact: true });
  const question = 'Count the supplied evidence records.';
  await panel.getByRole('textbox', { name: 'What change or evidence would you like to understand?' }).fill(question);
  await panel.getByRole('button', { name: 'Save question', exact: true }).click();
  const current = panel.getByRole('region', { name: 'Current question', exact: true });
  await expect(current.getByRole('heading', { name: question })).toBeVisible();
  await current.getByRole('button', { name: 'Learn a method · training preview', exact: true }).click();
  await expect(page).toHaveURL(/\/improvements\?learning=/u);
  const detail = page.getByRole('region', { name: 'Capability learning preview', exact: true });
  await expect(detail.getByRole('status')).toHaveText('Building a method');
  await f.generate();
  await f.train();
  await detail.getByRole('button', { name: 'Refresh learning status', exact: true }).click();
  await expect(detail.getByRole('status')).toHaveText('Training preview ready');
  await expect(detail.getByRole('heading', { name: 'Synthetic evidence count', exact: true })).toBeVisible();
  await expect(detail).toContainText('has not passed independent validation');
  await expect(detail.getByRole('region', { name: 'Observation', exact: true })).toContainText('1');
  await detail.getByRole('button', { name: 'Evidence 1 · e0', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Sources' })).toContainText(question);
  await page.keyboard.press('Escape');
  await expectNoSeriousAccessibilityViolations(page, 'P6 capability training preview');
  await expectLayoutIntegrity(page, 'P6 capability training preview');
  await page.screenshot({ path: 'test-results/p6-02a-capability-learning.png', fullPage: true });
  await page.reload();
  await expect(detail.getByRole('status')).toHaveText('Training preview ready');
  expect(f.requests).toHaveLength(1);
  expect(f.core.stack.db.get('SELECT count(*) AS count FROM ac_executions')).toEqual({ count: 1 });
  expect(f.core.stack.db.get('SELECT count(*) AS count FROM cg_problem_episodes')).toEqual({ count: 0 });
  expect(f.core.stack.db.get("SELECT count(*) AS count FROM se_sources WHERE source_kind = 'CAPABILITY_OUTPUT'")).toEqual({ count: 0 });
});

test('engineering qualification fixture activates through Improvements and executes the selected method through Workshop', async ({ page }) => {
  test.setTimeout(60_000);
  const f = await startCapabilityLearningHttpFixture(roots, cores, undefined, resolve('apps/control-center/dist'));
  f.core.stack.userControl.acknowledgeBookmark();
  f.core.stack.userControl.completeOnboarding('en');
  await f.learn(await f.create());
  await f.generate();
  await f.train();
  const db = f.core.stack.db;
  const candidate = db.get<{ evaluation_id: string; capability_id: string }>(
    'SELECT learning.evaluation_id,body.capability_id FROM ev_learning_attempts AS learning JOIN ev_capability_bodies AS body USING(candidate_id)',
  )!;
  const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
  const url = new URL(opened.openUrl);
  url.pathname = '/improvements';
  url.searchParams.set('evaluation', candidate.evaluation_id);
  await page.goto(url.href);
  await expect(page.getByRole('region', { name: 'Capability validation · Queued for local evaluation', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enable this capability', exact: true })).toHaveCount(0);
  // Owner-level synthetic qualification enables a browser mechanism test, not L2 benefit evidence.
  db.run(
    "UPDATE ev_evaluations SET state = 'PASS',result_json = ? WHERE evaluation_id = ?",
    JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_BROWSER_OWNER_FIXTURE' }),
    candidate.evaluation_id,
  );
  await page.reload();
  await page.getByRole('button', { name: 'Enable this capability', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Enabled', exact: true })).toBeDisabled();
  expect(db.get("SELECT active_evaluation_id FROM ev_policy_state WHERE slot_kind = 'TASK_CAPABILITY'")).toEqual({
    active_evaluation_id: candidate.evaluation_id,
  });
  url.pathname = '/workshop';
  url.searchParams.delete('evaluation');
  await page.goto(url.href);
  const panel = page.getByRole('region', { name: 'Problem analysis', exact: true });
  const question = 'Count evidence with the enabled method.';
  await panel.getByRole('textbox', { name: 'What change or evidence would you like to understand?' }).fill(question);
  await panel.getByRole('button', { name: 'Save question', exact: true }).click();
  const current = panel.getByRole('region', { name: 'Current question', exact: true });
  await current.getByRole('combobox', { name: 'Analysis method', exact: true }).selectOption(candidate.capability_id);
  await expect(current).toContainText('Check the inputs and applicability');
  await current.getByRole('button', { name: 'Analyze', exact: true }).click();
  await expect.poll(() => db.get<{ count: number }>("SELECT count(*) AS count FROM ac_executions WHERE purpose = 'TASK'")!.count).toBe(1);
  await f.train();
  await current.getByRole('button', { name: 'Refresh status', exact: true }).click();
  await expect(current.getByRole('status')).toHaveText('Analysis ready');
  await expect(current.getByRole('region', { name: 'Observation', exact: true })).toContainText('1');
  await expect(current).toContainText('User-reported outcome: Unknown');
  await expectNoSeriousAccessibilityViolations(page, 'P6 enabled method result');
  await expectLayoutIntegrity(page, 'P6 enabled method result');
  const associationSummary = panel.locator('summary').filter({ hasText: /^Correct an episode’s question$/ });
  const confirmAssociation = panel.getByRole('button', { name: 'Confirm association correction', exact: true });
  await expect(confirmAssociation).toHaveCount(0);
  await associationSummary.click();
  await expect(panel.getByRole('combobox', { name: 'Episode to correct', exact: true })).toBeVisible();
  await expect(panel.getByRole('combobox', { name: 'Correct question', exact: true })).toBeVisible();
  await expect(confirmAssociation).toBeVisible();
  await expectLayoutIntegrity(page, 'P6 association correction expanded');
  await associationSummary.click();
  await expect(confirmAssociation).toHaveCount(0);
  await expectLayoutIntegrity(page, 'P6 association correction collapsed again');
  await page.screenshot({ path: 'test-results/p6-02b-activated-method.png', fullPage: true });
  await page.reload();
  await panel.getByRole('region', { name: 'Saved questions', exact: true }).getByRole('button', { name: question, exact: true }).click();
  await expect(current.getByRole('status')).toHaveText('Analysis ready');
  expect(f.requests).toHaveLength(1);
  expect(db.get('SELECT count(*) AS count FROM se_capability_output_receipts')).toEqual({ count: 1 });
  expect(db.get('SELECT count(*) AS count FROM cg_problem_episodes')).toEqual({ count: 1 });
});

test('product change proposal remains unqualified, downloads from Improvements and links actual validation evidence', async ({ page }) => {
  test.setTimeout(60_000);
  const f = await startCapabilityLearningHttpFixture(
    roots,
    cores,
    async () => ({
      kind: 'REQUIRES_PRODUCT_CHANGE',
      proposal: {
        boundary: 'FILE_PARSER',
        problemSummary: 'The requested archive has no current parser.',
        evidenceAliases: ['e0'],
        owner: 'SourceEvidence',
        consumers: ['Explicit file import'],
        minimumContract: 'Read the selected archive into exact Source evidence.',
        replacementPaths: [],
        expectedBenefit: 'Analyze the requested archive.',
        testSamples: [{ input: 'One text entry.', expected: 'One Source with file lineage.' }],
        effectRange: 'Read only the selected file; no external writes.',
      },
    }),
    resolve('apps/control-center/dist'),
  );
  f.core.stack.userControl.acknowledgeBookmark();
  f.core.stack.userControl.completeOnboarding('en');
  const problem = await f.create([], undefined, 'Read my selected archive.');
  const { attempt } = await f.learn(problem);
  await f.generate();
  const evaluationId = f.core.stack.db.get<{ evaluation_id: string }>('SELECT evaluation_id FROM ev_learning_attempts')!.evaluation_id;
  const validationText = 'The isolated parser validation correctly rejected a truncated archive.';
  const validation = await f.create([], undefined, validationText);
  await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform),
    url = new URL(opened.openUrl);
  url.pathname = '/improvements';
  url.searchParams.set('evaluation', evaluationId);
  await page.goto(url.href);
  await page.getByRole('link', { name: 'View product change proposal', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Product change proposal', exact: true });
  await expect(panel).toContainText('Read the selected archive into exact Source evidence.');
  const downloading = page.waitForEvent('download');
  await panel.getByRole('button', { name: 'Download development proposal', exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^sapilume-product-change-.*\.md$/u);
  const file = await download.path();
  expect(file).not.toBeNull();
  expect(readFileSync(file!, 'utf8')).toContain(problem.goalEvidenceSpanId!);
  await panel.getByLabel('Development version', { exact: true }).fill('isolated-dev:abc123');
  await panel.getByLabel('Result summary', { exact: true }).fill('The malformed archive test passed.');
  await panel.getByRole('combobox', { name: 'Source', exact: true }).selectOption(validation.goalSourceId!);
  await panel.getByRole('checkbox', { name: validationText, exact: true }).check();
  await panel.getByRole('button', { name: 'Link validation evidence and result', exact: true }).click();
  await expect(panel.getByRole('status')).toContainText('isolated-dev:abc123');
  const view = await f.read(attempt.learningAttemptId);
  expect(view.qualification).toBe('UNQUALIFIED');
  expect(view.productChange!.continuation!.validationRefs).toEqual([
    { sourceId: validation.goalSourceId!, sourceRevisionId: validation.goalSourceRevisionId!, evidenceSpanId: validation.goalEvidenceSpanId! },
  ]);
  await expectNoSeriousAccessibilityViolations(page, 'P6 product change proposal');
  await expectLayoutIntegrity(page, 'P6 product change proposal');
  await page.screenshot({ path: 'test-results/p6-05-product-change-proposal.png', fullPage: true });
  expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
  expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ev_policy_state WHERE active_candidate_id IS NOT NULL')).toEqual({ n: 0 });
});
