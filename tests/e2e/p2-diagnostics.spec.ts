import { existsSync, readFileSync } from 'node:fs';
import {
  expect,
  expectLayoutIntegrity,
  expectNoSeriousAccessibilityViolations,
  navigateTo,
  openReadyControlCenter,
  test,
} from './control-center-fixture';

test('runs explicit full diagnostics and previews before creating a redacted local support bundle', async ({ page }, testInfo) => {
  await openReadyControlCenter(page);
  await navigateTo(page, '/system');

  const fullResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/v1/diagnostics/recheck' && response.status() === 200,
  );
  await page.getByRole('button', { name: 'Run checks', exact: true }).click();
  const receipt = await (await fullResponse).json() as {
    mode: string;
    checks: Array<{ checkId: string; status: string; reasonCode: string }>;
  };
  expect(receipt.mode).toBe('ONLINE');
  expect(receipt.checks.map(({ checkId, status, reasonCode }) => ({ checkId, status, reasonCode }))).toEqual([
    { checkId: 'ONLINE_SUMMARY', status: 'PASS', reasonCode: 'OK' },
    { checkId: 'LIFECYCLE_STATE', status: 'PASS', reasonCode: 'OK' },
    { checkId: 'QUICK_CHECK', status: 'PASS', reasonCode: 'OK' },
    { checkId: 'FOREIGN_KEY_CHECK', status: 'PASS', reasonCode: 'OK' },
    { checkId: 'OWNER_INVARIANTS', status: 'PASS', reasonCode: 'OK' },
  ]);
  await expect(page.getByRole('heading', { name: 'Check results', exact: true })).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Redacted support bundle', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create support bundle', exact: true })).toHaveCount(0);
  const destinationPath = testInfo.outputPath('sapilume-support.json');
  await page.getByRole('textbox', { name: 'Save location', exact: true }).fill(destinationPath);
  await page.getByRole('button', { name: 'Preview support bundle', exact: true }).click();
  await expect(page.getByText('BUILD · SUMMARY · CHECKS · FINDINGS · CONTENT_FREE_EVENTS')).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page, 'support bundle preview');
  await expectLayoutIntegrity(page, 'support bundle preview');

  const createResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/v1/diagnostics/support/create' && response.status() === 200,
  );
  await page.getByRole('button', { name: 'Create support bundle', exact: true }).click();
  const created = await (await createResponse).json() as { path: string; bytes: number };
  expect(created.path).toBe(destinationPath);
  expect(existsSync(created.path)).toBe(true);
  const text = readFileSync(created.path, 'utf8');
  expect(Buffer.byteLength(text)).toBe(created.bytes);
  expect(text).toContain('SAPILUME_SUPPORT_BUNDLE_V1');
  expect(text).not.toMatch(/\/Users\/|credential|prompt|response|https?:\/\/[^" ]+\?/iu);
});
