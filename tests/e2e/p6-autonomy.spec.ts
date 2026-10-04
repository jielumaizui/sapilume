import { rmSync } from 'node:fs';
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

async function settingsFixture(page: import('@playwright/test').Page) {
  const f = await startCapabilityLearningHttpFixture(roots, cores, undefined, resolve('apps/control-center/dist'));
  f.core.stack.userControl.acknowledgeBookmark();
  f.core.stack.userControl.completeOnboarding('en');
  const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
  const url = new URL(opened.openUrl);
  url.pathname = '/settings';
  await page.goto(url.href);
  await expect(page.getByRole('region', { name: 'Start continuous work', exact: true })).toBeVisible();
  return f;
}

test('one explicit setup saves actual model grants and budgets, then pause retains selected validated use across reload', async ({ page }) => {
  const f = await settingsFixture(page);
  const panel = page.getByRole('region', { name: 'Start continuous work', exact: true });
  const save = panel.getByRole('button', { name: 'Save and work within this scope', exact: true });
  await expect(save).toBeDisabled();
  await panel.getByRole('combobox', { name: /^Mode/u }).selectOption('BOUNDED_AUTO');
  await panel.getByRole('checkbox', { name: /LLM · synthetic-capability-model/u }).check();
  await panel.getByRole('checkbox', { name: 'Learn and validate analysis methods within budget', exact: true }).check();
  await panel.getByRole('checkbox', { name: 'Use qualified capabilities', exact: true }).check();
  await panel.getByRole('checkbox', { name: 'Automatically activate capabilities that pass all checks', exact: true }).check();
  await panel.getByRole('spinbutton', { name: 'Daily learning calls', exact: true }).fill('4');
  await panel.getByRole('checkbox', { name: 'I confirm these Sources, real-data model purposes and limits', exact: true }).check();
  await save.click();
  await expect(panel.getByRole('status')).toHaveText('Choices and actual permissions were saved together.');
  const saved = f.core.stack.autonomySetup.read();
  expect(saved).toMatchObject({
    mode: 'BOUNDED_AUTO',
    envelope: { dailyModelCalls: 4, capabilityLearning: true, useQualifiedCapabilities: true, automaticActivation: true },
  });
  const userId = f.core.stack.userControl.getState().userId;
  const purposes = f.core.stack.dataLifecycle.listCurrentGrantedGrants('MODEL_PROCESSING', userId).map((grant) => grant.scope.modelPurpose);
  for (const purpose of ['CAPABILITY_BUILD', 'PROBLEM_ANALYSIS', 'COGNITION_INTERPRETATION'])
    expect(purposes).toContainEqual({ mode: 'EXACT', value: purpose });
  await panel.getByRole('combobox', { name: /^Mode/u }).selectOption('LEARNING_PAUSED');
  await panel.getByRole('checkbox', { name: 'I confirm these Sources, real-data model purposes and limits', exact: true }).check();
  await save.click();
  await expect(panel.getByRole('status')).toHaveText('Choices and actual permissions were saved together.');
  expect(f.core.stack.autonomySetup.read()).toMatchObject({ mode: 'LEARNING_PAUSED', envelope: saved.envelope });
  await page.reload();
  await expect(panel.getByRole('combobox', { name: /^Mode/u })).toHaveValue('LEARNING_PAUSED');
  await expect(panel.getByRole('checkbox', { name: 'Use qualified capabilities', exact: true })).toBeChecked();
  await expectNoSeriousAccessibilityViolations(page, 'P6 once setup and pause');
  await page.getByRole('combobox', { name: 'Text size', exact: true }).selectOption('200');
  await page.setViewportSize({ width: 320, height: 900 });
  await expectLayoutIntegrity(page, 'P6 once setup at 320px and 200% text');
});

test('public disclosure requires selecting an exact Source passage and pins its separate approval in the autonomy envelope', async ({ page }) => {
  const f = await settingsFixture(page);
  const text = 'Public measurement terminology: calendar alignment and comparable units.';
  const problem = await f.create([], undefined, text);
  await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  await page.reload();
  const setup = page.getByRole('region', { name: 'Tavily external evidence setup', exact: true });
  await page.getByRole('button', { name: 'Enable automatic search', exact: true }).click();
  await setup.getByRole('checkbox', { name: 'Enable profile (not disclosure authorization)', exact: true }).check();
  await setup.getByLabel('API key 1', { exact: true }).fill('tvly-synthetic-browser-key-00000001');
  await setup.getByRole('button', { name: 'Save profile', exact: true }).click();
  await expect(setup.getByLabel('API key 1', { exact: true })).toHaveValue('');
  await expect(setup.getByRole('checkbox', { name: 'Allow admitted public web content to supply automatic query terms', exact: true })).not.toBeChecked();
  await setup.getByRole('button', { name: 'Choose passages for public disclosure', exact: true }).click();
  await setup.getByRole('combobox', { name: /^Inspect a Source/u }).selectOption(problem.goalSourceId!);
  await setup.getByRole('checkbox', { name: text, exact: true }).check();
  await expect(setup).toContainText('1 passages explicitly selected');
  await setup.getByRole('textbox', { name: /In your own words, approve/u }).fill('I allow only the selected public passage to supply Tavily query terms.');
  await setup.getByRole('button', { name: 'Save separate authorization', exact: true }).click();
  await expect(setup.getByRole('button', { name: 'Revoke external search authorization', exact: true })).toBeVisible();
  await page.reload();
  const panel = page.getByRole('region', { name: 'Start continuous work', exact: true });
  await expect(panel).toContainText('1 public passages approved');
  await panel.getByRole('combobox', { name: /^Mode/u }).selectOption('BOUNDED_AUTO');
  await panel.getByRole('checkbox', { name: 'Automatically seek evidence within the approved public material scope', exact: true }).check();
  await panel.getByRole('checkbox', { name: 'I confirm these Sources, real-data model purposes and limits', exact: true }).check();
  await panel.getByRole('button', { name: 'Save and work within this scope', exact: true }).click();
  await expect(panel.getByRole('status')).toHaveText('Choices and actual permissions were saved together.');
  const state = f.core.stack.autonomySetup.read();
  expect(state.envelope!.publicSearchAuthorization).toEqual({
    authorizationId: state.availablePublicSearchAuthorization!.authorizationId,
    generation: state.availablePublicSearchAuthorization!.generation,
  });
  expect(state.availablePublicSearchAuthorization).toMatchObject({ allowAdmittedWeb: false, declaredPublicSpanCount: 1 });
  expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM se_external_search_attempts')).toEqual({ n: 0 });
  await expectNoSeriousAccessibilityViolations(page, 'P6 exact public disclosure selection');
  await expectLayoutIntegrity(page, 'P6 exact public disclosure selection');
});
