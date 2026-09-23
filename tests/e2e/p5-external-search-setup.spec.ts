import { expect, expectLayoutIntegrity, expectNoSeriousAccessibilityViolations, navigateTo, openReadyControlCenter, test } from './control-center-fixture';

test('configures a synthetic Tavily key and separate approval without exposing a search action', async ({ page }) => {
  await openReadyControlCenter(page, 'en');
  await navigateTo(page, '/settings');

  const setup = page.getByRole('region', { name: 'Tavily external evidence setup' });
  await expect(setup.getByRole('button', { name: 'Save separate authorization' })).toBeDisabled();
  await page.getByRole('button', { name: 'Enable automatic search' }).click();
  await expect(page.getByRole('button', { name: 'Disable automatic search' })).toBeVisible();

  await setup.getByRole('checkbox', { name: 'Enable profile (not disclosure authorization)' }).check();
  const key = setup.getByLabel('API key 1 (same quota pool)');
  await key.fill('tvly-synthetic-browser-key-00000001');
  await setup.getByRole('button', { name: 'Save profile' }).click();
  await expect(key).toHaveValue('');
  await expect(setup.getByRole('button', { name: 'Save separate authorization' })).toBeDisabled();

  await setup.getByRole('textbox', { name: /In your own words, approve/u }).fill('I approve public evidence queries to Tavily for my exact requests.');
  await setup.getByRole('button', { name: 'Save separate authorization' }).click();
  await expect(setup.getByText('Local authorization recorded; no request is sent until an eligible plan is explicitly started.')).toBeVisible();
  await expect(setup.getByText('Saving this setup does not send a request.', { exact: false })).toBeVisible();
  await expect(setup.getByRole('button', { name: /Search now|Fetch now/u })).toHaveCount(0);
  await expectNoSeriousAccessibilityViolations(page, 'P5 external search local setup');

  await setup.getByRole('button', { name: 'Revoke external search authorization' }).click();
  await expect(setup.getByRole('button', { name: 'Save separate authorization' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Text size', exact: true }).selectOption('200');
  await page.setViewportSize({ width: 320, height: 900 });
  await expectLayoutIntegrity(page, 'P5 external search local setup at 320px and 200% text');
});
