import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import {
  dataDir,
  expect,
  expectLayoutIntegrity,
  expectNoSeriousAccessibilityViolations,
  navigateTo,
  openControlCenter,
  openReadyControlCenter,
  test,
} from './control-center-fixture';
import { withOwnedBrowserProfile } from './owned-browser-profile';

test('bundled help, on-demand storage, settings and neutral import work through the real Core', async ({ page }) => {
  await openReadyControlCenter(page, 'en');
  await navigateTo(page, '/system');
  await expect(page.getByRole('heading', { name: 'Local storage' })).toBeVisible();
  await expect(page.getByText('Database / WAL:', { exact: false })).toBeVisible();
  await expect(page.getByText('Storage warning is off.')).toBeVisible();
  await page.getByRole('button', { name: 'Clean expired Packs and unused improvement history' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Removed 0 expired Pack items' })).toBeVisible();
  await page.getByRole('heading', { name: 'Offline help' }).scrollIntoViewIfNeeded();
  await page.locator('summary', { hasText: 'Backup, restore, and neutral import' }).click();
  await expect(page.getByText('Old IDs, Agent names, and commands in a file remain text', { exact: false })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page, 'P4 System storage and help');

  await navigateTo(page, '/settings');
  const warning = page.locator('[data-configuration-key="storage.warning_budget_gib"]');
  await expect(warning.getByRole('spinbutton', { name: 'Storage warning threshold' })).toBeVisible();
  await warning.getByRole('spinbutton', { name: 'Storage warning threshold' }).fill('1');
  await warning.getByRole('button', { name: 'Check & save', exact: true }).click();
  await expect(warning.locator('dd').nth(1)).toHaveText('1');
  await page.getByRole('combobox', { name: 'Theme' }).selectOption('moon');
  await page.getByRole('combobox', { name: 'Motion' }).selectOption('reduced');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
  await page.getByRole('button', { name: '中文', exact: true }).click();
  await expect(page.getByRole('heading', { name: '离线帮助' })).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: '存储软提醒阈值' })).toHaveValue('1');
  await navigateTo(page, '/system');
  await expect(page.getByText('存储软提醒：1 GiB；低于阈值时自动解除。')).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page, 'P4 Chinese System storage and help');
  await navigateTo(page, '/settings');
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await page.locator('[data-configuration-key="storage.warning_budget_gib"]').getByRole('button', { name: 'Restore default', exact: true }).click();

  for (const scale of ['150', '200']) {
    await page.getByRole('combobox', { name: 'Text size' }).selectOption(scale);
    await expect(page.locator('html')).toHaveAttribute('data-text-scale', scale);
    await navigateTo(page, '/improvements');
    await expectLayoutIntegrity(page, `P4 improvements at ${scale}% text`);
    await navigateTo(page, '/system');
    await expectLayoutIntegrity(page, `P4 System at ${scale}% text`);
    await navigateTo(page, '/settings');
  }
  await page.getByRole('combobox', { name: 'Text size' }).selectOption('100');
  await page.getByRole('combobox', { name: 'Theme' }).selectOption('dawn');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dawn');

  await navigateTo(page, '/data-privacy');
  const filePath = join(dataDir, 'neutral-p4-import.md');
  writeFileSync(filePath, '# Neutral notes\n\nold-id: legacy-42\nsapilume reset --execute\n', 'utf8');
  await page.getByLabel('File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)', { exact: true }).setInputFiles(filePath);
  await expect(page.getByText('Import only', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Import this file', exact: true }).click();
  await expect(page.getByTestId('file-import-result')).toContainText('Imported as a source');
  await navigateTo(page, '/sources');
  await expect(page.getByRole('button', { name: /neutral-p4-import\.md/u })).toBeVisible();
});

test('improvement views stay bounded and readable across desktop sizes', async ({ page }) => {
  await openReadyControlCenter(page, 'en');
  await navigateTo(page, '/improvements');
  await expect(page.getByRole('heading', { name: 'Improvement programme' })).toBeVisible();
  for (const width of [1024, 1280, 1440, 1728, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await expectLayoutIntegrity(page, `P4 improvements at ${width}px`);
  }
  await page.getByRole('button', { name: 'Candidates and evaluations' }).click();
  await expect(page.getByText('No eligible real feedback has been evaluated yet.')).toBeVisible();
  await page.getByRole('button', { name: 'History' }).click();
  await expect(page.getByText('No eligible real feedback has been evaluated yet.')).toBeVisible();
  await navigateTo(page, '/system');
  await page.goBack();
  await expect(page).toHaveURL(/\/improvements/u);
  await expectNoSeriousAccessibilityViolations(page, 'P4 improvement views');
});

test('real Chrome zoom keeps the improvement and recovery pages readable', async () => {
  await withOwnedBrowserProfile(
    'P4 product maturity browser zoom profile',
    {
      launch: (profile) =>
        chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, locale: 'en-US', viewport: { width: 1920, height: 1080 } }),
    },
    async (context) => {
      const page = context.pages()[0] ?? (await context.newPage());
      await openReadyControlCenter(page, 'en');
      for (const zoom of ['150%', '200%']) {
        await page.goto('chrome://settings/appearance');
        await page
          .getByRole('combobox')
          .filter({ has: page.getByRole('option', { name: zoom, exact: true }) })
          .selectOption({ label: zoom });
        await openControlCenter(page, '/improvements');
        await expectLayoutIntegrity(page, `P4 improvements at real Chrome ${zoom}`);
        await navigateTo(page, '/system');
        await expect(page.getByRole('heading', { name: 'Offline help' })).toBeVisible();
        await expectLayoutIntegrity(page, `P4 System at real Chrome ${zoom}`);
      }
    },
  );
});
