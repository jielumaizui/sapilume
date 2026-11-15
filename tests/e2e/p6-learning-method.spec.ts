import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { openControlCenter } from '../../apps/core/dist/composition/control-center-launcher.js';
import type { RunningCore } from '../../apps/core/src/composition/root';
import { startCapabilityLearningHttpFixture } from '../../apps/core/src/test-support/capability-learning-http-fixture';
import { syntheticLearningMethodBuild } from '../../apps/core/src/test-support/learning-method-fixture';
import { expectLayoutIntegrity, expectNoSeriousAccessibilityViolations } from './control-center-fixture';

const roots: string[] = [],
  cores: RunningCore[] = [];
test.afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('Improvements requests an actual learner and shows its resource wait without an activation control', async ({ page }) => {
  const f = await startCapabilityLearningHttpFixture(
    roots,
    cores,
    async () => ({ kind: 'INSUFFICIENT_INPUT', reason: 'No comparable input.', question: 'Which windows and units are comparable?' }),
    resolve('apps/control-center/dist'),
    async () => syntheticLearningMethodBuild(),
  );
  f.core.stack.userControl.acknowledgeBookmark();
  f.core.stack.userControl.completeOnboarding('en');
  for (let index = 0; index < 3; index++) {
    await f.learn(await f.create([], undefined, `Independent engineering learning goal ${randomUUID()}.`));
    await f.generate();
  }
  const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
  const url = new URL(opened.openUrl);
  url.pathname = '/settings';
  await page.goto(url.href);
  await page.getByRole('combobox', { name: 'Text size', exact: true }).selectOption('200');
  await page.locator('nav a[href="/improvements"]').click();
  await expect(page).toHaveURL(/\/improvements$/u);
  const panel = page.getByRole('region', { name: 'Learning workflow improvement', exact: true });
  await expect(panel).toContainText('Settled independent attempts: 3 / 3');
  await panel.getByRole('textbox', { name: 'How should the learning workflow improve?', exact: true }).fill('Check input units before building a method.');
  await panel.getByRole('button', { name: 'Improve learning workflow', exact: true }).click();
  await expect(page).toHaveURL(/\/improvements\?learning=/u);
  const detail = page.getByRole('region', { name: 'Learning workflow comparison', exact: true });
  await expect(detail.getByRole('heading', { name: 'Learning workflow comparison', exact: true })).toBeVisible();
  await f.generate();
  const work = f.core.stack.capabilityEvaluationWork,
    claim = work.claimDue(Date.now(), 1)[0]!;
  await work.executeClaim(claim, new AbortController().signal);
  await detail.getByRole('button', { name: 'Refresh learning status', exact: true }).click();
  await expect(detail.getByRole('region', { name: 'Independent comparison progress', exact: true })).toContainText('Waiting for budget or evaluation capacity');
  await expect(detail).toContainText('Initial budget estimate:');
  await expect(detail).not.toContainText('Evidence unavailable');
  await expect(detail).toContainText('independent comparison: 0 / 24');
  await expect(detail.getByRole('button', { name: 'Enable this learning workflow', exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 900 });
  await expectNoSeriousAccessibilityViolations(page, 'P6 learner comparison resource wait');
  await expectLayoutIntegrity(page, 'P6 learner at 320px and 200% text');
  await page.screenshot({ path: 'test-results/p6-06-learning-method-resource-wait.png', fullPage: true });
  expect(f.learnerRequests).toHaveLength(1);
  expect(f.core.stack.db.get("SELECT state FROM ev_policy_state WHERE slot_kind = 'LEARNING_METHOD'")).toEqual({ state: 'BASELINE' });
});
