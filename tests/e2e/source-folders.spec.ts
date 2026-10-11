import { type Browser, expect, expectNoSeriousAccessibilityViolations, navigateTo, openReadyControlCenter, test } from './control-center-fixture';
import { runE2EWithCleanup } from './process-message';

function foldersFor(shape: string, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    folderId: `folder-${index}`,
    parentFolderId: index === 0 ? null : `folder-${shape === 'deep' ? index - 1 : 0}`,
    displayName: `Folder ${String(index).padStart(5, '0')}`,
    folderRevision: 1,
  }));
}

for (const shape of ['deep', 'broad']) {
  for (const count of [100, 1_000, 10_000]) {
    test(`Source folder selectors preserve ${shape} ${count} keyboard access`, async ({ browser }: { browser: Browser }, testInfo) => {
      const context = await browser.newContext({ locale: 'en-US' });
      await runE2EWithCleanup('folder browser context', async () => {
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await openReadyControlCenter(page);
        await page.route('**/api/v1/source-folders', (route) => route.fulfill({ json: { folders: foldersFor(shape, count) } }));
        const cdp = await context.newCDPSession(page);
        await cdp.send('Performance.enable');
        const before = await cdp.send('Performance.getMetrics');
        await page.evaluate(() => {
          const samples: number[] = [];
          Object.assign(window, { folderLongTasks: samples });
          new PerformanceObserver((list) => samples.push(...list.getEntries().map((entry) => entry.duration))).observe({ type: 'longtask' });
        });
        const start = performance.now();
        await navigateTo(page, '/sources');
        const selector = page.getByRole(count <= 1_000 ? 'combobox' : 'button', { name: 'Folder', exact: true });
        if (count <= 1_000) await expect(selector.locator('option')).toHaveCount(count + 1);
        else await expect(selector).toHaveText('All Sources');
        const renderMs = performance.now() - start;
        await selector.focus();
        const endStart = performance.now();
        await selector.press('End');
        if (count <= 1_000) await expect(selector).toHaveValue(`folder-${count - 1}`);
        else await expect(selector).toContainText(`Folder ${String(count - 1).padStart(5, '0')}`);
        await expect(page.getByLabel('Name', { exact: true })).toHaveValue(`Folder ${String(count - 1).padStart(5, '0')}`);
        if (count <= 1_000) await expect(page.getByRole('combobox', { name: 'Parent folder', exact: true }).locator('option')).toHaveCount(count);
        else await expect(page.getByRole('button', { name: 'Parent folder', exact: true })).toBeVisible();
        const endMs = performance.now() - endStart;
        await expect(selector).toBeFocused();
        await selector.press('Home');
        if (count <= 1_000) await expect(selector).toHaveValue('');
        else await expect(selector).toHaveText('All Sources');
        await selector.press('ArrowDown');
        if (count <= 1_000) await expect(selector).toHaveValue('folder-0');
        else await expect(selector).toHaveText('Folder 00000');
        await expect(page.getByRole('combobox', { name: 'Parent folder', exact: true }).locator('option')).toHaveCount(1);
        const optionTextBytes = await selector.evaluate((element) => new TextEncoder().encode(element.textContent ?? '').length);
        expect(optionTextBytes).toBeLessThan(count * 100);
        const after = await cdp.send('Performance.getMetrics');
        const longTasks = await page.evaluate(() => (window as unknown as { folderLongTasks: number[] }).folderLongTasks);
        const metrics = after.metrics
          .filter(({ name }) => ['TaskDuration', 'ScriptDuration', 'JSHeapUsedSize', 'Nodes'].includes(name))
          .map((item) => ({
            ...item,
            before: before.metrics.find(({ name }) => name === item.name)?.value,
          }));
        await testInfo.attach('folder-selector-measurements', {
          body: JSON.stringify({ shape, count, renderMs, endMs, optionTextBytes, longTasks, metrics }, null, 2),
          contentType: 'application/json',
        });
        if (count > 1_000) {
          await selector.click();
          const dialog = page.getByRole('dialog', { name: 'Folder', exact: true });
          await expect(dialog.getByRole('status')).toHaveText(`${count} folders`);
          expect(await dialog.getByRole('listitem').count()).toBeLessThan(20);
          await dialog.getByRole('list').getByRole('button').first().focus();
          await page.keyboard.press('End');
          await expect(dialog.getByRole('button', { name: /Folder 09999$/ })).toBeFocused();
          await page.keyboard.press('Enter');
          await expect(dialog).not.toBeVisible();
          await expect(selector).toBeFocused();
          const parent = page.getByRole('button', { name: 'Parent folder', exact: true });
          await parent.click();
          const parentDialog = page.getByRole('dialog', { name: 'Parent folder', exact: true });
          await parentDialog.getByLabel('Search folders', { exact: true }).fill('Folder 09999');
          await expect(parentDialog.getByRole('status')).toHaveText('0 folders');
          await parentDialog.getByLabel('Search folders', { exact: true }).fill('Folder 00000');
          await expect(parentDialog.getByRole('status')).toHaveText('1 folders');
          await parentDialog.getByRole('button', { name: 'Folder 00000', exact: true }).click();
          await expect(parent).toHaveText('Folder 00000');
          await expect(parent).toBeFocused();
          await selector.click();
          await dialog.getByLabel('Search folders', { exact: true }).fill('Folder 05000');
          await expect(dialog.getByRole('status')).toHaveText('1 folders');
          await page.keyboard.press('Escape');
          await expect(dialog).not.toBeVisible();
          await expect(selector).toBeFocused();
        }
        await navigateTo(page, '/');
        await expect(page.locator('[data-garden-hero]')).toBeVisible();
        await expect(selector).toHaveCount(0);
        await page.goBack();
        const restoredName = count <= 1_000 ? 'Folder 00000' : 'Folder 09999';
        if (count <= 1_000) {
          await expect(selector.locator('option')).toHaveCount(count + 1);
          await expect(selector).toHaveValue('folder-0');
        } else await expect(selector).toContainText(restoredName);
        await expect(page.getByLabel('Name', { exact: true })).toHaveValue(restoredName);
        await page.reload();
        await expect(page.getByLabel('Name', { exact: true })).toHaveValue(restoredName);
        expect(errors).toEqual([]);
      }, [() => context.close()]);
    });
  }

  test(`Source folders retain accessibility at ${shape} 10000`, async ({ browser }: { browser: Browser }, testInfo) => {
    // Axe's full 10k-option analysis is separate from the UI interaction budget.
    test.setTimeout(240_000);
    const context = await browser.newContext({ locale: 'en-US' });
    await runE2EWithCleanup('folder accessibility context', async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await page.route('**/api/v1/source-folders', (route) => route.fulfill({ json: { folders: foldersFor(shape, 10_000) } }));
      await navigateTo(page, '/sources');
      await page.getByRole('button', { name: 'Folder', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Folder', exact: true }).getByRole('status')).toHaveText('10000 folders');
      const start = performance.now();
      await expectNoSeriousAccessibilityViolations(page, `${shape} Source folders`);
      await testInfo.attach('axe-duration', {
        body: JSON.stringify({ shape, count: 10_000, axeMs: performance.now() - start }),
        contentType: 'application/json',
      });
    }, [() => context.close()]);
  });
}
