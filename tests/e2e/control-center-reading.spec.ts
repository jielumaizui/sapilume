import { runE2EWithCleanup } from './process-message';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  agentCard,
  type Browser,
  canonicalUrl,
  expect,
  expectGardenHealthy,
  expectNoSeriousAccessibilityViolations,
  htmlLang,
  navigateTo,
  openReadyControlCenter,
  setInterfaceConfiguration,
  startCoreInstance,
  stopCoreInstance,
  test,
} from './control-center-fixture';

const controlCenterManifest = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../apps/control-center/dist/.vite/manifest.json', import.meta.url)), 'utf8'),
) as Record<string, { file: string; name?: string; isDynamicEntry?: boolean }>;

function dynamicAsset(name: string): string {
  const record = Object.values(controlCenterManifest).find((candidate) => candidate.name === name && candidate.isDynamicEntry === true);
  if (record === undefined) throw new Error(`missing dynamic asset for ${name}`);
  return `/${record.file}`;
}

test('Garden does not prefetch the three cognition reading surfaces', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      const reads: string[] = [];
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (
          [
            '/api/v1/sources',
            '/api/v1/cognition-operations',
            '/api/v1/cognition-quality-findings',
            '/api/v1/cognitions',
            '/api/v1/cognition-hive/tiles',
            '/api/v1/cognition-hive/moc',
          ].includes(path)
        ) {
          reads.push(path);
        }
      });
      await openReadyControlCenter(page);
      await expect(page.locator('[data-garden-hero]')).toBeVisible();
      expect(reads).toEqual([]);
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('Inspector code loads only when requested and only for its active kind', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      const requestedAssets = new Set<string>();
      page.on('request', (request) => requestedAssets.add(new URL(request.url()).pathname));
      const panelAsset = dynamicAsset('InspectorPanel');
      const domainAssets = [dynamicAsset('SourceInspectorContent'), dynamicAsset('WorkshopInspectorContent'), dynamicAsset('CognitionInspectorContent')];

      await openReadyControlCenter(page);
      await expect(page.locator('[data-garden-hero]')).toBeVisible();
      expect(requestedAssets.has(panelAsset)).toBe(false);
      expect(domainAssets.some((asset) => requestedAssets.has(asset))).toBe(false);

      await navigateTo(page, '/agents');
      expect(requestedAssets.has(panelAsset)).toBe(false);
      await agentCard(page, 'codex').getByRole('button', { name: 'View details', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Codex details' })).toBeVisible();
      expect(requestedAssets.has(panelAsset)).toBe(true);
      expect(domainAssets.some((asset) => requestedAssets.has(asset))).toBe(false);
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('representative pages, Inspector and restore Dialog have no serious accessibility violations', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await page.setViewportSize({ width: 1440, height: 1000 });

      await expect(page.locator('[data-garden-hero]')).toBeVisible();
      await expectNoSeriousAccessibilityViolations(page, 'Garden');
      const managementPages = [
        ['/sources', 'Sources'],
        ['/workshop', 'Cognition Workshop'],
        ['/hive', 'Cognition Hive'],
        ['/agents', 'Agents'],
        ['/data-privacy', 'Data & privacy'],
        ['/settings', 'Settings'],
        ['/system', 'See the blooms, and listen for the roots.'],
      ] as const;
      for (const [path, heading] of managementPages) {
        await navigateTo(page, path);
        await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
        if (path === '/hive') {
          await expect(page.getByText('The global cognition space has no usable cognition yet.', { exact: true })).toBeInViewport();
        }
        await expectNoSeriousAccessibilityViolations(page, path);
      }

      await navigateTo(page, '/agents');
      await agentCard(page, 'codex').getByRole('button', { name: 'View details', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Codex details' })).toBeVisible();
      await expectNoSeriousAccessibilityViolations(page, 'Agent Inspector');
      await page.keyboard.press('Escape');

      await navigateTo(page, '/data-privacy');
      await page.getByRole('textbox', { name: 'Backup file path (.sapbk)' }).fill('/tmp/missing.sapbk');
      await page.getByRole('button', { name: 'Restore from backup', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Confirm backup restore' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Close dialog' })).toBeFocused();
      await expectNoSeriousAccessibilityViolations(page, 'Restore Dialog');
      await page.getByRole('button', { name: 'Close dialog' }).click();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('Garden stays honest while browser-only appearance preferences persist', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);

      await expect(page.getByText('Dawn drifts over root and bud;', { exact: true })).toBeVisible();
      await expect(page.getByText('thought opens petal by petal.', { exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Cognition growth', exact: true })).toBeVisible();
      await expect(page.getByText('Formation stays traceable', { exact: true })).toBeVisible();
      await expect(page.getByText(/^\d+ forming · \d+ covered · \d+ holes$/)).toBeVisible();
      await expect(page.getByText(/^\d+ failed · \d+ conflict$/)).toBeVisible();
      await expect(page.getByRole('link', { name: 'Manage data-use permissions', exact: true })).toHaveAttribute('href', '/data-privacy');
      await expect(page.locator('canvas[data-garden-canvas]')).toBeVisible();
      await expect(page.locator('[data-canvas-enhanced="true"]')).toHaveCount(1);
      await expect(page.locator('nav a[href="/sources"]')).toHaveCount(1);
      await expect(page.locator('nav a[href="/workshop"]')).toHaveCount(1);
      await expect(page.locator('nav a[href="/hive"]')).toHaveCount(1);

      await page.getByRole('button', { name: 'Theme', exact: true }).click();
      await expect(page.locator('[data-garden-hero]')).toBeVisible();
      await expect(page).toHaveURL(canonicalUrl);

      await navigateTo(page, '/settings');
      await page.getByRole('combobox', { name: 'Theme', exact: true }).selectOption('moon');
      await page.getByRole('combobox', { name: 'Motion', exact: true }).selectOption('reduced');
      await page.getByRole('combobox', { name: 'Text size', exact: true }).selectOption('125');
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
      await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
      await expect(page.locator('html')).toHaveAttribute('data-text-scale', '125');

      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
      await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
      await expect(page.locator('html')).toHaveAttribute('data-text-scale', '125');
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('sapilume.ui-preferences.v1') ?? '{}'))).toEqual({
        themePreference: 'moon',
        reduceMotion: 'reduced',
        textScale: '125',
      });

      await page.setViewportSize({ width: 1024, height: 900 });
      await navigateTo(page, '/');
      await expect(page.getByText('Stars settle on the garden path;', { exact: true })).toBeVisible();
      await expect(page.getByText('the mind takes shape in dew.', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      await navigateTo(page, '/settings');
      await page.getByRole('combobox', { name: 'Theme', exact: true }).selectOption('dawn');
      await navigateTo(page, '/');
      await expect(page.getByText('Dawn drifts over root and bud;', { exact: true })).toBeVisible();
      await expect(page.getByText('thought opens petal by petal.', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(await htmlLang(page)).toBe('en');
      await navigateTo(page, '/settings');
      await page.getByRole('button', { name: '中文', exact: true }).click();
      await navigateTo(page, '/');
      await expect(page.getByText(/^\d+ 项处理中 · \d+ 段已覆盖 · \d+ 处缺口$/)).toBeVisible();
      await expect(page.getByText(/^\d+ 项失败 · \d+ 项冲突$/)).toBeVisible();
      await expect(page.getByRole('link', { name: '管理数据使用许可', exact: true })).toHaveAttribute('href', '/data-privacy');
      await navigateTo(page, '/settings');
      await page.getByRole('button', { name: 'English', exact: true }).click();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('opening a second tab does not invalidate the first tab CSRF token', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const first = await context.newPage();
      await openReadyControlCenter(first);
      await expectGardenHealthy(first);

      const second = await context.newPage();
      await second.goto(canonicalUrl);
      await expectGardenHealthy(second);

      await navigateTo(first, '/settings');
      await navigateTo(second, '/settings');
      await first.getByRole('button', { name: '中文', exact: true }).click();
      await expect(first.getByRole('heading', { name: '系统设置', exact: true })).toBeVisible();

      await second.getByRole('button', { name: 'English', exact: true }).click();
      await first.reload();
      await expect(first.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('a rejected language command does not create an optimistic local state', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await expectGardenHealthy(page);

      await navigateTo(page, '/settings');

      await page.route('**/api/v1/user-control/locale', async (route) => {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'CSRF_TOKEN_MISMATCH' } }),
        });
      });
      await page.getByRole('button', { name: '中文', exact: true }).click();

      await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
      expect(await htmlLang(page)).toBe('en');
      await expect(page.getByRole('region', { name: 'Interface language' }).getByRole('alert')).toContainText('was not committed');
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('an Agent command failure stays with the exact card and action area', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await navigateTo(page, '/agents');
      await page.route('**/api/v1/user-control/agents/preference', async (route) => {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'AGENT_PREFERENCE_CONFLICT' } }),
        });
      });

      const codexCard = page.getByRole('listitem').filter({ hasText: 'Codex' }).first();
      await codexCard.getByRole('button', { name: 'Disable', exact: true }).click();

      await expect(codexCard.getByText('Enabled', { exact: true })).toBeVisible();
      await expect(codexCard.getByRole('alert')).toContainText('AGENT_PREFERENCE_CONFLICT');
      await expect(page.locator('main > [role="alert"]')).toHaveCount(0);
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('rerun state, stable address and language survive a core restart', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'zh-CN' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await expectGardenHealthy(page);

      await navigateTo(page, '/settings');

      await page.getByRole('button', { name: 'Run first-time setup again', exact: true }).click();
      await expect(
        page.getByRole('button', {
          name: '我知道了，继续 / Got it, continue',
          exact: true,
        }),
      ).toBeVisible();
      await page.reload();
      await expect(
        page.getByRole('button', {
          name: '我知道了，继续 / Got it, continue',
          exact: true,
        }),
      ).toBeVisible();

      const addressBeforeRestart = canonicalUrl;
      await stopCoreInstance();
      await startCoreInstance();
      expect(canonicalUrl).toBe(addressBeforeRestart);

      await page.reload();
      await expect(
        page.getByRole('button', {
          name: '我知道了，继续 / Got it, continue',
          exact: true,
        }),
      ).toBeVisible();
      expect(page.url()).toBe(canonicalUrl);
      expect(await htmlLang(page)).toBe('en');

      await page.getByRole('button', { name: '我知道了，继续 / Got it, continue', exact: true }).click();
      await page.getByRole('button', { name: 'Finish and open the Control Center', exact: true }).click();
      await expectGardenHealthy(page);
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('the detected Codex is enabled by default and the toggle persists', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await expectGardenHealthy(page);
      await navigateTo(page, '/agents');

      // The shared E2E owner injects one isolated compatible Codex observation;
      // no test reads the developer's PATH or Agent profile.
      await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
      await expect(page.getByText('Codex', { exact: true })).toBeVisible();
      const codex = agentCard(page, 'codex');
      await expect(codex.getByText('Installed version')).toBeVisible();
      await expect(codex.getByText('Enabled', { exact: true })).toBeVisible();
      await expect(codex.getByText('Connecting · Waiting for the Sapilume Codex plugin')).toBeVisible();

      await codex.getByRole('button', { name: 'Disable', exact: true }).click();
      await expect(codex.getByText('Disabled', { exact: true })).toBeVisible();

      await page.reload();
      await expect(codex.getByText('Disabled', { exact: true })).toBeVisible();

      await navigateTo(page, '/settings');
      await page.getByRole('button', { name: '中文', exact: true }).click();
      await navigateTo(page, '/agents');
      await expect(codex.getByText('已关闭接入', { exact: true })).toBeVisible();
      await expect(codex.getByText('等待安装 Sapilume Codex 插件')).toBeVisible();
      await codex.getByRole('button', { name: '开启接入', exact: true }).click();
      await expect(codex.getByText('已开启接入', { exact: true })).toBeVisible();

      await navigateTo(page, '/settings');
      await page.getByRole('button', { name: 'English', exact: true }).click();
      await navigateTo(page, '/agents');
      await expect(codex.getByText('Enabled', { exact: true })).toBeVisible();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('needs attention, diagnostics and re-detect render and work', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await expectGardenHealthy(page);
      await navigateTo(page, '/system');

      await expect(
        page.getByRole('heading', {
          name: 'See the blooms, and listen for the roots.',
          exact: true,
        }),
      ).toBeVisible();
      const healthGrid = page.locator('[data-health-grid]');
      await expect(healthGrid.locator('article')).toHaveCount(4);
      await expect(healthGrid.locator('article').nth(0)).toContainText('Local Core');
      await expect(healthGrid.locator('article').nth(1)).toContainText('Local database');
      await expect(healthGrid.locator('article').nth(2)).toContainText('Source & cognition index');
      await expect(healthGrid.locator('article').nth(3)).toContainText('Current runtime boundary');
      await expect(page.locator('[data-diagnostic-log]')).toContainText('cognition.index');
      await expect(page.locator('[data-future-note]')).toContainText('Evolution · Future capability');
      await expect(page.locator('[data-page-stack]')).toHaveCSS('animation-duration', '0.36s');
      await expect(page.locator('[data-page-stack]')).toHaveCSS('animation-timing-function', 'cubic-bezier(0.22, 0.82, 0.24, 1.08)');

      const sessionResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/v1/diagnostics/recheck' && response.status() === 200,
      );
      await page.getByRole('button', { name: 'Run checks', exact: true }).click();
      await sessionResponse;
      await expect(page.getByText('Checks complete; the latest Core state is loaded.')).toBeVisible();
      await page.route('**/api/v1/diagnostics/recheck', async (route) => {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'DIAGNOSTICS_QUICK_CHECK_FAILED' } }),
        });
      });
      await page.getByRole('button', { name: 'Run checks', exact: true }).click();
      await expect(page.getByText('Checks failed; the last Core-confirmed state is retained.')).toBeVisible();
      await expect(healthGrid.locator('article')).toHaveCount(4);
      await page.unroute('**/api/v1/diagnostics/recheck');

      await expect(page.getByRole('heading', { name: 'Needs attention', exact: true })).toBeVisible();
      await expect(page.getByText('Nothing needs your attention.')).toBeVisible();

      await expect(page.getByRole('region', { name: 'Diagnostics', exact: true })).toBeVisible();
      await expect(page.getByText('Core version')).toBeVisible();
      await expect(page.locator('[data-diagnostic-log]')).toContainText('background.work');

      await navigateTo(page, '/agents');
      await page.getByRole('button', { name: 'Re-detect', exact: true }).click();
      await expect(page.getByText('Codex', { exact: true })).toBeVisible();

      await navigateTo(page, '/settings');
      await page.getByRole('button', { name: '中文', exact: true }).click();
      await navigateTo(page, '/system');
      await expect(page.getByRole('heading', { name: '需要处理', exact: true })).toBeVisible();
      await expect(page.getByRole('region', { name: '诊断', exact: true })).toBeVisible();
      await navigateTo(page, '/settings');
      await page.getByRole('button', { name: 'English', exact: true }).click();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('Inspector keeps one URL, history and focus lifecycle across management pages', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await navigateTo(page, '/agents');

      const agentDetails = agentCard(page, 'codex').getByRole('button', { name: 'View details', exact: true });
      await agentDetails.click();
      await expect(page).toHaveURL(/\/agents\?inspect=agent&agentId=/);
      const inspector = page.getByRole('dialog', { name: 'Codex details' });
      await expect(inspector).toBeVisible();
      await expect(inspector).toHaveCSS('animation-duration', '0.38s');
      await expect(inspector).toHaveCSS('animation-timing-function', 'cubic-bezier(0.2, 0.82, 0.22, 1)');
      await expect(page.getByRole('button', { name: 'Close details' })).toBeFocused();
      await expect(inspector.getByText('Expected connection')).toBeVisible();
      await expect(inspector.getByText('Observed connection')).toBeVisible();

      await inspector.getByRole('button', { name: 'Theme', exact: true }).click();
      await expect(inspector).toBeVisible();
      await inspector.getByRole('button', { name: '中文', exact: true }).click();
      const chineseInspector = page.getByRole('dialog', { name: 'Codex 详情' });
      await expect(chineseInspector).toBeVisible();
      await chineseInspector.getByRole('button', { name: 'English', exact: true }).click();

      await page.keyboard.press('Shift+Tab');
      expect(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null)).toBe(true);
      await page.keyboard.press('Escape');
      await expect(page).toHaveURL(new URL('/agents', canonicalUrl).href);
      await expect(agentDetails).toBeFocused();

      await agentDetails.click();
      await page.goBack();
      await expect(page).toHaveURL(new URL('/agents', canonicalUrl).href);
      await expect(inspector).toHaveCount(0);

      await page.getByRole('button', { name: 'Re-detect', exact: true }).click();
      await navigateTo(page, '/system');
      const activityDetails = page.getByRole('button', { name: 'View activity details' }).first();
      await activityDetails.click();
      await expect(page).toHaveURL(/\/system\?inspect=diagnostic-activity&activityId=/);
      await expect(page.getByRole('dialog', { name: 'Activity details' })).toBeVisible();
      await page.locator('[data-inspector-scrim]').click({ position: { x: 8, y: 8 } });
      await expect(page).toHaveURL(new URL('/system', canonicalUrl).href);
      await expect(activityDetails).toBeFocused();

      await page.goto(new URL('/system?inspect=needs-attention&issueId=missing', canonicalUrl).href);
      await expect(page.getByRole('dialog', { name: 'Details unavailable' })).toBeVisible();
      await expect(page.getByText('This item is no longer in the current Core snapshot.')).toBeVisible();
      await page.getByRole('button', { name: 'Close details' }).click();
      await expect(page).toHaveURL(new URL('/system', canonicalUrl).href);

      await setInterfaceConfiguration(page, 'en', 'dawn', '100', 'reduced');
      await navigateTo(page, '/agents');
      await expect(page.locator('[data-page-stack]')).toHaveCSS('animation-duration', '0.12s');
      await agentCard(page, 'codex').getByRole('button', { name: 'View details', exact: true }).click();
      const reducedInspector = page.getByRole('dialog', { name: 'Codex details' });
      await expect(reducedInspector).toHaveCSS('animation-duration', '0.12s');
      await expect(reducedInspector).toHaveCSS('animation-timing-function', 'ease-out');
      const reducedScrim = page.locator('[data-inspector-scrim]');
      await expect(reducedScrim).toHaveCSS('animation-name', /scrim-fade-in/);
      await expect(reducedScrim).toHaveCSS('animation-duration', '0.12s');
      await expect(reducedScrim).toHaveCSS('backdrop-filter', 'blur(4px)');
      expect(
        await reducedScrim.evaluate((element) => {
          const effect = element.getAnimations()[0]?.effect;
          if (!(effect instanceof KeyframeEffect)) return null;
          const metadata = new Set(['offset', 'computedOffset', 'easing', 'composite']);
          return effect.getKeyframes().map((frame) => ({
            animatedProperties: Object.keys(frame)
              .filter((key) => !metadata.has(key))
              .sort(),
            opacity: frame.opacity,
          }));
        }),
      ).toEqual([
        { animatedProperties: ['opacity'], opacity: '0' },
        { animatedProperties: ['opacity'], opacity: '1' },
      ]);
      await reducedInspector.getByRole('button', { name: 'Close details' }).click();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});
