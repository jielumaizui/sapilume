import { expect, expectLayoutIntegrity, expectNoSeriousAccessibilityViolations, navigateTo, openReadyControlCenter, test } from './control-center-fixture';

test('a judgment standard stays structured from Workshop creation through Hive correction', async ({ page }) => {
  test.setTimeout(90_000);
  await openReadyControlCenter(page, 'en');
  await navigateTo(page, '/workshop');

  const editor = page.getByRole('region', { name: 'Judgment standard', exact: true });
  await editor.getByRole('button', { name: 'Enable judgment standards', exact: true }).click();
  await editor.getByRole('textbox', { name: 'Your exact normative wording', exact: true }).fill('Choose reversible changes when evidence is incomplete.');
  await editor.getByRole('textbox', { name: 'Decision domain', exact: true }).fill('architecture changes');
  await editor.getByRole('textbox', { name: 'Situation', exact: true }).fill('Evidence is incomplete and rollback matters.');
  await editor.getByRole('textbox', { name: 'Required cues (one per line)', exact: true }).fill('uncertain evidence');
  await editor.getByRole('textbox', { name: 'What to do', exact: true }).fill('Verify a rollback path before committing.');
  await editor.getByRole('textbox', { name: 'Evidence requirement', exact: true }).fill('An independent source must challenge the proposed change.');
  await editor.getByRole('textbox', { name: 'Scope summary', exact: true }).fill('Architecture changes with incomplete evidence.');
  await editor.getByRole('textbox', { name: 'Activities (one per line)', exact: true }).fill('implementation');
  await editor.getByRole('textbox', { name: 'Objects (one per line)', exact: true }).fill('architecture');
  await editor.getByRole('checkbox', { name: 'The exact wording covers the material applicability above', exact: true }).check();
  await editor.getByRole('button', { name: 'Save judgment standard', exact: true }).click();
  await expect(editor.getByRole('status')).toContainText('Judgment standard saved. Established');
  await expectNoSeriousAccessibilityViolations(page, 'P5 judgment standard Workshop');

  await navigateTo(page, '/hive');
  const current = page.getByRole('button', { name: /Choose reversible changes when evidence is incomplete\./u });
  await expect(current).toBeVisible();
  await current.click();
  const inspector = page.getByRole('dialog', { name: 'Cognition Hive' });
  await expect(inspector.getByRole('heading', { name: 'Structured rule', exact: true })).toBeVisible();
  await expect(inspector.getByText('Evidence requirements describe what is needed', { exact: false })).toBeVisible();
  await expect(inspector.getByText('Established', { exact: true })).toBeVisible();
  await expect(inspector.getByRole('button', { name: 'Correct', exact: true })).toHaveCount(0);

  await inspector
    .getByRole('textbox', { name: 'Your exact normative wording', exact: true })
    .fill('Choose reversible changes only when their rollback path has been verified.');
  await inspector.getByRole('combobox', { name: 'Revision relation', exact: true }).selectOption('NARROWS');
  await inspector.getByRole('button', { name: 'Save new revision', exact: true }).click();
  await expect(inspector.getByText('Choose reversible changes only when their rollback path has been verified.', { exact: true }).first()).toBeVisible();
  await expect(inspector.getByRole('button', { name: 'Correct', exact: true })).toHaveCount(0);
  await expectNoSeriousAccessibilityViolations(page, 'P5 judgment standard Hive Inspector');

  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await navigateTo(page, '/settings');
  await page.getByRole('combobox', { name: 'Text size', exact: true }).selectOption('200');
  await navigateTo(page, '/hive');
  await page.setViewportSize({ width: 320, height: 900 });
  await expectLayoutIntegrity(page, 'P5 judgment standard Hive at 320px and 200% text');
  await page.getByRole('button', { name: /Choose reversible changes only when their rollback path has been verified\./u }).click();
  await expectLayoutIntegrity(page, 'P5 judgment standard Inspector at 320px and 200% text');
  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await navigateTo(page, '/settings');
  await page.getByRole('button', { name: '中文', exact: true }).click();
  await navigateTo(page, '/workshop');
  await expect(page.getByRole('region', { name: '判断标准', exact: true })).toBeVisible();
});
