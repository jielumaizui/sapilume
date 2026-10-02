import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { startCapabilityLearningHttpFixture } from '../../apps/core/src/test-support/capability-learning-http-fixture';
import type { RunningCore } from '../../apps/core/src/composition/root';
import { openControlCenter } from '../../apps/core/dist/composition/control-center-launcher.js';
import { expectNoSeriousAccessibilityViolations, expectLayoutIntegrity } from './control-center-fixture';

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
  await f.learn(await f.create()); await f.generate(); await f.train();
  const db = f.core.stack.db;
  const candidate = db.get<{ evaluation_id: string; capability_id: string }>(
    'SELECT learning.evaluation_id,body.capability_id FROM ev_learning_attempts AS learning JOIN ev_capability_bodies AS body USING(candidate_id)',
  )!;
  const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
  const url = new URL(opened.openUrl);
  url.pathname = '/improvements'; url.searchParams.set('evaluation', candidate.evaluation_id);
  await page.goto(url.href);
  await expect(page.getByRole('region', { name: 'Capability validation · Queued for local evaluation', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enable this capability', exact: true })).toHaveCount(0);
  // Owner-level synthetic qualification enables a browser mechanism test, not L2 benefit evidence.
  db.run("UPDATE ev_evaluations SET state = 'PASS',result_json = ? WHERE evaluation_id = ?",
    JSON.stringify({ state: 'QUALIFIED',reasonCode: 'SYNTHETIC_BROWSER_OWNER_FIXTURE' }),candidate.evaluation_id);
  await page.reload();
  await page.getByRole('button', { name: 'Enable this capability', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Enabled', exact: true })).toBeDisabled();
  expect(db.get("SELECT active_evaluation_id FROM ev_policy_state WHERE slot_kind = 'TASK_CAPABILITY'")).toEqual({
    active_evaluation_id: candidate.evaluation_id,
  });
  url.pathname = '/workshop'; url.searchParams.delete('evaluation');
  await page.goto(url.href);
  const panel = page.getByRole('region', { name: 'Problem analysis',exact: true });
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
  await page.screenshot({ path: 'test-results/p6-02b-activated-method.png', fullPage: true });
  await page.reload();
  await panel.getByRole('region', { name: 'Saved questions', exact: true }).getByRole('button', { name: question, exact: true }).click();
  await expect(current.getByRole('status')).toHaveText('Analysis ready');
  expect(f.requests).toHaveLength(1);
  expect(db.get('SELECT count(*) AS count FROM se_capability_output_receipts')).toEqual({ count: 1 });
  expect(db.get('SELECT count(*) AS count FROM cg_problem_episodes')).toEqual({ count: 1 });
});
