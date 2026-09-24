import { expect, expectLayoutIntegrity, expectNoSeriousAccessibilityViolations, navigateTo, openReadyControlCenter, test } from './control-center-fixture';

test('approves, lowers and revokes one exact decision-support envelope without changing the feature switch', async ({ page }) => {
  await openReadyControlCenter(page, 'en');
  await navigateTo(page, '/settings');
  const envelope = page.getByRole('region', { name: 'Decision-support automation envelope' });
  await expect(envelope.getByRole('button', { name: 'Preview exact approval text' })).toBeDisabled();
  await page.getByRole('button', { name: 'Enable decision support', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Disable decision support', exact: true })).toBeVisible();

  const approve = async (revision: number) => {
    await envelope.getByRole('button', { name: 'Preview exact approval text' }).click();
    const text = await envelope.getByText(/^I authorize Sapilume/u).textContent();
    if (text === null) throw new Error('exact envelope approval text missing');
    const input = envelope.getByRole('textbox', { name: 'Type the complete text above to approve' });
    await input.fill(`${text} changed`);
    await expect(envelope.getByRole('button', { name: 'Approve this envelope' })).toBeDisabled();
    await input.fill(text);
    await envelope.getByRole('button', { name: 'Approve this envelope' }).click();
    await expect(envelope.getByText(`Approved revision ${revision}`)).toBeVisible();
  };

  await envelope.getByRole('combobox', { name: 'Maximum cadence' }).selectOption('NORMAL');
  await envelope.getByRole('combobox', { name: 'Maximum depth' }).selectOption('EXPANDED');
  await envelope.getByRole('checkbox', { name: 'Allow automatic activation within envelope' }).check();
  await approve(1);
  await envelope.getByRole('combobox', { name: 'Maximum cadence' }).selectOption('QUIET');
  await envelope.getByRole('combobox', { name: 'Maximum depth' }).selectOption('COMPACT');
  await expect(envelope.getByRole('button', { name: 'Approve this envelope' })).toHaveCount(0);
  await approve(2);
  await envelope.getByRole('button', { name: 'Revoke envelope' }).click();
  await expect(envelope.getByText('No active envelope')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Disable decision support', exact: true })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page, 'P5 decision-support envelope');
  await page.getByRole('combobox', { name: 'Text size', exact: true }).selectOption('200');
  await page.setViewportSize({ width: 320, height: 900 });
  await expectLayoutIntegrity(page, 'P5 decision-support envelope at 320px and 200% text');
});
