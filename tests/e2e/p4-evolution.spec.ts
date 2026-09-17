import { expect, expectNoSeriousAccessibilityViolations, navigateTo, openReadyControlCenter, test } from './control-center-fixture';

test('opens the real improvement page, enables scoped analysis, and stops it', async ({ page }) => {
  await openReadyControlCenter(page, 'en');
  await navigateTo(page, '/improvements');
  await expect(page.getByRole('heading', { name: 'Improvement programme' })).toBeVisible();
  await expect(page.getByText('Off', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Enable local analysis' }).click();
  await expect(page.getByText('On', { exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: 'Improvement prompt limit' }).selectOption('QUIET');
  await page.getByRole('button', { name: 'Save prompt limit' }).click();
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Improvement prompt limit' })).toHaveValue('QUIET');
  await page.getByRole('button', { name: 'Candidates and evaluations' }).click();
  await expect(page.getByText('No eligible real feedback has been evaluated yet.')).toBeVisible();
  await page.getByRole('button', { name: 'Findings' }).click();
  await page.getByRole('combobox', { name: 'Agent' }).selectOption({ label: 'Codex' });
  await page.getByRole('radio', { name: /All eligible Sources/u }).check();
  await page.getByRole('button', { name: 'Grant local improvement analysis' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expectNoSeriousAccessibilityViolations(page, 'Improvement programme');
  await page.getByRole('button', { name: 'Stop improvements' }).click();
  await expect(page.getByText('Off', { exact: true })).toBeVisible();
});
