import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  expect,
  expectLayoutIntegrity,
  expectNoSeriousAccessibilityViolations,
  navigateTo,
  openReadyControlCenter,
  seedPortableArchiveContent,
  test,
} from './control-center-fixture';

test('previews and cancels an encrypted portable archive without publishing a file', async ({ page }) => {
  const destinationRoot = mkdtempSync(join(tmpdir(), 'sapilume-p2-06c-e2e-'));
  const destination = join(destinationRoot, 'cancelled.sappa');
  try {
    await openReadyControlCenter(page);
    await navigateTo(page, '/data-privacy');

    const panel = page.getByTestId('portable-archive-panel');
    await panel.getByLabel('Archive destination path', { exact: true }).fill(destination);
    await panel.getByRole('button', { name: 'Create archive preview', exact: true }).click();
    await expect(panel.getByTestId('portable-archive-preview')).toBeVisible();
    await expectNoSeriousAccessibilityViolations(page, 'portable archive preview');
    await expectLayoutIntegrity(page, 'portable archive preview');

    await panel.getByRole('button', { name: 'Cancel archive', exact: true }).click();
    await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was cancelled; no file was published.');
    expect(existsSync(destination)).toBe(false);
  } finally {
    rmSync(destinationRoot, { recursive: true, force: true });
  }
});

test('keeps the Chinese preview on the same durable cut and cancels it without publication', async ({ page }) => {
  const destinationRoot = mkdtempSync(join(tmpdir(), 'sapilume-p2-06c-e2e-zh-'));
  const destination = join(destinationRoot, 'cancelled.sappa');
  try {
    await openReadyControlCenter(page, 'zh');
    await navigateTo(page, '/data-privacy');

    const panel = page.getByTestId('portable-archive-panel');
    await panel.getByLabel('归档目标路径', { exact: true }).fill(destination);
    await panel.getByRole('button', { name: '创建归档预览', exact: true }).click();
    await expect(panel.getByTestId('portable-archive-preview')).toBeVisible();
    await expect(panel.getByTestId('portable-archive-preview')).toContainText('本地模型产物：按设计不存在');

    await panel.getByRole('button', { name: '取消归档', exact: true }).click();
    await expect(panel.getByTestId('portable-archive-result')).toContainText('归档已取消，未发布任何文件。');
    expect(existsSync(destination)).toBe(false);
  } finally {
    rmSync(destinationRoot, { recursive: true, force: true });
  }
});

test('shows an accessible live encryption state for a real content archive', async ({ page }) => {
  test.setTimeout(120_000);
  const destinationRoot = mkdtempSync(join(tmpdir(), 'sapilume-p2-06c-e2e-progress-'));
  const destination = join(destinationRoot, 'accessible-progress.sappa');
  try {
    const seeded = await seedPortableArchiveContent();
    expect(seeded.contentBytes).toBe(64 * 1024 * 1024);
    await openReadyControlCenter(page);
    await navigateTo(page, '/data-privacy');

    const panel = page.getByTestId('portable-archive-panel');
    await panel.getByLabel('Archive destination path', { exact: true }).fill(destination);
    await panel.getByRole('button', { name: 'Create archive preview', exact: true }).click();
    const preview = panel.getByTestId('portable-archive-preview');
    await preview.getByLabel('Archive passphrase', { exact: true }).fill('portable e2e cancellation passphrase');
    await preview.getByRole('button', { name: 'Create encrypted archive', exact: true }).click();

    const progress = panel.getByTestId('portable-archive-progress');
    await expect(progress).toBeVisible();
    await expect(progress.getByRole('progressbar')).toHaveAttribute('aria-labelledby', 'portable-archive-progress-label');
    await expectNoSeriousAccessibilityViolations(page, 'portable archive live progress');
    await expectLayoutIntegrity(page, 'portable archive live progress');
    await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was verified and published.', {
      timeout: 60_000,
    });
    expect(existsSync(destination)).toBe(true);
  } finally {
    rmSync(destinationRoot, { recursive: true, force: true });
  }
});

test('cancels a live encryption operation and publishes nothing', async ({ page }) => {
  test.setTimeout(120_000);
  const destinationRoot = mkdtempSync(join(tmpdir(), 'sapilume-p2-06c-e2e-cancel-live-'));
  const destination = join(destinationRoot, 'cancelled-during-encryption.sappa');
  try {
    const seeded = await seedPortableArchiveContent();
    expect(seeded.contentBytes).toBe(64 * 1024 * 1024);
    await openReadyControlCenter(page);
    await navigateTo(page, '/data-privacy');

    const panel = page.getByTestId('portable-archive-panel');
    await panel.getByLabel('Archive destination path', { exact: true }).fill(destination);
    await panel.getByRole('button', { name: 'Create archive preview', exact: true }).click();
    const preview = panel.getByTestId('portable-archive-preview');
    await preview.getByLabel('Archive passphrase', { exact: true }).fill('portable live cancellation passphrase');
    await preview.getByRole('button', { name: 'Create encrypted archive', exact: true }).click();

    const progress = panel.getByTestId('portable-archive-progress');
    await expect(progress).toBeVisible();
    await progress.getByRole('button', { name: 'Cancel archive', exact: true }).click();
    await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was cancelled; no file was published.', {
      timeout: 60_000,
    });
    expect(existsSync(destination)).toBe(false);
  } finally {
    rmSync(destinationRoot, { recursive: true, force: true });
  }
});

test('creates one encrypted portable archive through Data & Privacy', async ({ page }) => {
  test.setTimeout(120_000);
  const destinationRoot = mkdtempSync(join(tmpdir(), 'sapilume-p2-06c-e2e-'));
  const destination = join(destinationRoot, 'portable.sappa');
  try {
    await openReadyControlCenter(page);
    await navigateTo(page, '/data-privacy');

    const panel = page.getByTestId('portable-archive-panel');
    await expect(panel.getByRole('heading', { name: 'Encrypted portable archive', exact: true })).toBeVisible();
    await panel.getByLabel('Archive destination path', { exact: true }).fill(destination);
    await panel.getByRole('button', { name: 'Create archive preview', exact: true }).click();

    const preview = panel.getByTestId('portable-archive-preview');
    await expect(preview).toBeVisible();
    await expect(preview).toContainText('SAPPA01 v1');
    await expect(preview).toContainText('Safety limits: 500,000 items and a 128 GiB file.');
    await expect(preview.locator('time')).toHaveAttribute('dateTime', /Z$/u);
    await preview.getByLabel('Archive passphrase', { exact: true }).fill('portable e2e passphrase');
    await preview.getByRole('button', { name: 'Create encrypted archive', exact: true }).click();

    await expect(panel.getByTestId('portable-archive-result')).toContainText('The archive was verified and published.', {
      timeout: 60_000,
    });
    await expect(panel.getByTestId('portable-archive-receipt-facts')).toContainText('Local model artifacts: absent by design');
    await expectNoSeriousAccessibilityViolations(page, 'portable archive completion receipt');
    await expectLayoutIntegrity(page, 'portable archive completion receipt');
    await expect(panel.getByLabel('Archive passphrase', { exact: true })).toHaveCount(0);
    expect(existsSync(destination)).toBe(true);
    expect(statSync(destination).size).toBeGreaterThan(0);
  } finally {
    rmSync(destinationRoot, { recursive: true, force: true });
  }
});
