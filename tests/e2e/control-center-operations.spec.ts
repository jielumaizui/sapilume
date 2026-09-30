import type { Page, TestInfo } from '@playwright/test';
import type { CognitionDetailResponse } from '../../apps/core/src/adapters/loopback-http/contracts/hive.js';
import {
  agentCard,
  appendGapMarker,
  type Browser,
  canonicalUrl,
  chromium,
  dataDir,
  expect,
  expectFixedGardenHeroLines,
  expectGardenHealthy,
  expectInspectorGeometry,
  expectLayoutIntegrity,
  expectResponsiveColumns,
  LAYOUT_ROUTES,
  navigateTo,
  openControlCenter,
  openReadyControlCenter,
  setInterfaceConfiguration,
  startCoreInstance,
  stopCoreInstance,
  test,
} from './control-center-fixture';
import { withOwnedBrowserProfile } from './owned-browser-profile';
import { runE2EWithCleanup } from './process-message';

test('backup and restore round-trip through the Data & privacy section', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await expectGardenHealthy(page);

      // ConfigurationStore is non-security owner data, so the archive value is
      // restored instead of being reconciled from the current live database.
      await navigateTo(page, '/settings');
      const fileLimit = page.locator('[data-configuration-key="file.max_size_mib"]');
      await fileLimit.getByRole('spinbutton', { name: 'File import limit' }).fill('5');
      await fileLimit.getByRole('button', { name: 'Check & save', exact: true }).click();
      await expect(fileLimit.getByRole('spinbutton', { name: 'File import limit' })).toHaveValue('5');

      await navigateTo(page, '/data-privacy');
      await page.getByRole('button', { name: 'Create backup', exact: true }).click();
      const createdPath = page.locator('code', { hasText: '.sapbk' });
      await expect(createdPath).toBeVisible();
      const backupPath = (await createdPath.textContent()) as string;

      // Diverge after the backup so the assertion proves owner state, not merely
      // successful archive decoding and publication.
      await navigateTo(page, '/settings');
      await fileLimit.getByRole('spinbutton', { name: 'File import limit' }).fill('7');
      await fileLimit.getByRole('button', { name: 'Check & save', exact: true }).click();
      await expect(fileLimit.getByRole('spinbutton', { name: 'File import limit' })).toHaveValue('7');

      await navigateTo(page, '/data-privacy');
      await page.getByRole('textbox', { name: 'Backup file path (.sapbk)' }).fill(backupPath);
      await page.getByRole('button', { name: 'Restore from backup', exact: true }).click();
      await page.getByRole('button', { name: 'Confirm restore', exact: true }).click();

      await expect(page.getByText('Restore complete.')).toBeVisible();
      await navigateTo(page, '/settings');
      await expect(fileLimit.getByRole('spinbutton', { name: 'File import limit' })).toHaveValue('5');
      // The browser session survived the restore: a reload still reaches Core.
      await page.reload();
      await expect(fileLimit.getByRole('spinbutton', { name: 'File import limit' })).toHaveValue('5');
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('a restored browser session requires explicit confirmation before replaying an older Cognition command', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      const sessionId = async () =>
        page.evaluate(async () => {
          const sessionToken = window.localStorage.getItem('sapilume.web-session.v1');
          if (sessionToken === null) throw new Error('missing browser session token');
          const response = await fetch('/api/v1/session', { headers: { 'x-sapilume-web-session': sessionToken } });
          const session = (await response.json()) as { sessionId?: unknown };
          if (!response.ok || typeof session.sessionId !== 'string') throw new Error('browser session identity unavailable');
          return session.sessionId;
        });
      const beforeRestoreSessionId = await sessionId();

      await navigateTo(page, '/data-privacy');
      await page.getByRole('button', { name: 'Create backup', exact: true }).click();
      const createdPath = page.locator('code', { hasText: '.sapbk' });
      await expect(createdPath).toBeVisible();
      const backupPath = (await createdPath.textContent()) as string;
      await page.evaluate((commandSessionId) => {
        window.localStorage.setItem(
          'sapilume.cognition-command-resume.v1',
          JSON.stringify({
            'cognition-before-restore': {
              action: 'CORRECT',
              commandText: 'Review this pre-restore intent.',
              cognitionId: 'cognition-before-restore',
              expectedRevisionId: 'revision-before-restore',
              idempotencyKey: 'pre-restore-command-key',
              sessionId: commandSessionId,
            },
          }),
        );
      }, beforeRestoreSessionId);

      await page.getByRole('textbox', { name: 'Backup file path (.sapbk)' }).fill(backupPath);
      await page.getByRole('button', { name: 'Restore from backup', exact: true }).click();
      await page.getByRole('button', { name: 'Confirm restore', exact: true }).click();
      await expect(page.getByText('Restore complete.')).toBeVisible();
      const afterRestoreSessionId = await sessionId();
      expect(afterRestoreSessionId).not.toBe(beforeRestoreSessionId);

      let receiptReads = 0;
      let commandPosts = 0;
      let submittedCommandKey = '';
      page.on('request', (request) => {
        const pathname = new URL(request.url()).pathname;
        if (pathname.startsWith('/api/v1/cognition-command-receipts/')) receiptReads += 1;
        if (pathname === '/api/v1/cognition-commands') commandPosts += 1;
      });
      await page.route('**/api/v1/cognitions/cognition-before-restore', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            cognitionId: 'cognition-before-restore',
            cognitiveRevisionId: 'revision-before-restore',
            statement: 'T0 cognition remains unchanged.',
            type: 'WorldClaim',
            applicability: { summary: 'T0 scope', activities: [], objects: [], toolsTechnologies: [], environments: [], audiences: [] },
            allowedInfluence: ['DECISION_SUPPORT'],
            temporalValidity: { kind: 'STANDING' },
            uncertainty: 0,
            assertion: 'AUTO_DERIVED',
            provenanceHealth: 'HEALTHY',
            sourceIds: [],
            createdByOperationId: null,
            evidenceRefs: [],
            contextPackId: null,
            quality: { freshness: 'FRESH', findings: [], findingCount: 0, findingsTruncated: false, evaluatedAtMs: 1 },
            judgmentStandard: null,
          } satisfies CognitionDetailResponse),
        });
      });
      await page.route('**/api/v1/cognition-commands', async (route) => {
        const request = route.request().postDataJSON() as { idempotencyKey: string };
        submittedCommandKey = request.idempotencyKey;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            outcome: 'FINAL',
            operationId: 'explicit-post-restore-operation',
            commandId: 'explicit-post-restore-command',
            finalResult: 'NO_CHANGE',
            cognitionId: 'cognition-before-restore',
            detailCode: null,
            userAction: null,
          }),
        });
      });

      await page.goto(new URL('/hive?inspect=cognition&cognitionId=cognition-before-restore', canonicalUrl).href);
      const inspector = page.getByRole('dialog', { name: 'Cognition Hive' });
      await expect(inspector.getByText('T0 cognition remains unchanged.', { exact: true })).toBeVisible();
      const correctionDialog = page.getByRole('dialog', { name: 'Correct cognition' });
      await expect(correctionDialog).toBeVisible();
      await expect(correctionDialog.getByRole('status')).toHaveText(
        'This command belongs to an earlier browser session or restored data generation. Review it before confirming again.',
      );
      await expect(correctionDialog.getByRole('textbox', { name: 'Corrected statement', exact: true })).toHaveValue('Review this pre-restore intent.');
      expect(receiptReads).toBe(0);
      expect(commandPosts).toBe(0);
      expect(await page.evaluate(() => localStorage.getItem('sapilume.cognition-command-resume.v1'))).toContain('pre-restore-command-key');

      await correctionDialog.getByRole('button', { name: 'Confirm action', exact: true }).click();
      await expect.poll(() => commandPosts).toBe(1);
      expect(receiptReads).toBe(0);
      expect(submittedCommandKey).not.toBe('pre-restore-command-key');
      await expect(correctionDialog).toHaveCount(0);
      await expect(inspector.getByText('T0 cognition remains unchanged.', { exact: true })).toBeVisible();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('Needs Attention UI reconciles dismiss through the typed network contract', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      // Node-side route.fetch cannot reach the canonical *.localhost host on
      // macOS (no wildcard localhost DNS) and Playwright rewrites the Host
      // header to the target URL, so the Core canonical Host guard rejects it.
      // Capture the real authenticated session payload from a browser reload
      // instead — the browser resolves the canonical host natively.
      const realSessionResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/session' && response.status() === 200);
      await page.reload();
      const realSession = (await (await realSessionResponse).json()) as Record<string, unknown>;
      const attentionIssue = (index: number) => ({
        issueId: `ui-contract-issue-${index}`,
        code: 'AGENT_REPROBE_FAILED',
        objectKey: `codex-${index}`,
        detail: `The post-restore probe ${index} needs review.`,
        activeFromMs: 0,
        updatedAtMs: 1_780_000_000_000 - index,
      });
      const attentionIssues = Array.from({ length: 25 }, (_, index) => attentionIssue(index));
      let issueOpen = true;
      await page.route('**/api/v1/session', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ...realSession,
            needsAttention: {
              issues: issueOpen ? attentionIssues.slice(0, 20) : [],
              totalCount: issueOpen ? attentionIssues.length : 0,
              nextCursor: issueOpen ? 'ui-attention-page-two' : null,
            },
          }),
        });
      });
      await page.route('**/api/v1/needs-attention?*', async (route) => {
        expect(new URL(route.request().url()).searchParams.get('cursor')).toBe('ui-attention-page-two');
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            issues: attentionIssues.slice(20),
            totalCount: attentionIssues.length,
            nextCursor: null,
          }),
        });
      });
      await page.route('**/api/v1/needs-attention/dismiss', async (route) => {
        issueOpen = false;
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
      });

      await page.reload();
      const attentionLink = page.getByRole('link', { name: 'Needs attention · 25' });
      await expect(attentionLink).toBeVisible();
      await expectLayoutIntegrity(page, 'Needs Attention topbar entry');
      await attentionLink.click();
      await expect(page.getByRole('status')).toHaveText('Showing 20 of 25.');
      await page.getByRole('button', { name: 'Load more issues', exact: true }).click();
      await expect(page.getByRole('status')).toHaveText('Showing 25 of 25.');
      await page.getByRole('button', { name: 'View details', exact: true }).first().click();
      await expect(page.getByRole('dialog', { name: 'Agent re-detection failed after a restore' })).toBeVisible();
      await page.getByRole('button', { name: 'Dismiss', exact: true }).click();

      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.getByText('Nothing needs your attention.')).toBeVisible();
      await expect(attentionLink).toHaveCount(0);
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('a real connector gap flows through Core dismiss, refresh, Activity and Inspector', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      const addressBeforeRestart = canonicalUrl;

      await stopCoreInstance();
      expect(
        appendGapMarker(dataDir, {
          eventKind: 'USER_PROMPT_SUBMITTED',
          errorCode: 'CORE_UNREACHABLE',
        }),
      ).toBe(true);
      await startCoreInstance();
      expect(canonicalUrl).toBe(addressBeforeRestart);
      await page.reload();

      const attentionLink = page.getByRole('link', { name: 'Needs attention · 1' });
      await expect(attentionLink).toBeVisible();
      await attentionLink.click();
      await expect(page.getByText('Some conversation events could not be processed', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'View details', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Some conversation events could not be processed' })).toBeVisible();
      await page.getByRole('button', { name: 'Dismiss', exact: true }).click();

      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.getByText('Nothing needs your attention.')).toBeVisible();
      await expect(attentionLink).toHaveCount(0);
      const activity = page.getByRole('listitem').filter({ hasText: 'dismissed' }).first();
      await expect(activity).toBeVisible();
      await activity.getByRole('button', { name: 'View activity details', exact: true }).click();
      const activityInspector = page.getByRole('dialog', { name: 'Activity details' });
      await expect(activityInspector).toBeVisible();
      await expect(activityInspector.getByText('NEEDS_ATTENTION_DISMISSED', { exact: true })).toBeVisible();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('Garden motion pauses while the page is hidden', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US', reducedMotion: 'no-preference' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      const gardenCanvas = page.locator('[data-garden-canvas]');
      await expect(page.locator('html')).toHaveAttribute('data-page-visibility', 'visible');
      await expect(gardenCanvas).toBeVisible();
      const visibleFrame = await gardenCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
      await page.waitForTimeout(120);
      const nextVisibleFrame = await gardenCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
      expect(nextVisibleFrame).not.toBe(visibleFrame);

      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await expect(page.locator('html')).toHaveAttribute('data-page-visibility', 'hidden');
      await page.waitForTimeout(80);
      const hiddenFrame = await gardenCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
      await page.waitForTimeout(120);
      const nextHiddenFrame = await gardenCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
      expect(nextHiddenFrame).toBe(hiddenFrame);

      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await expect(page.locator('html')).toHaveAttribute('data-page-visibility', 'visible');
      await page.waitForTimeout(120);
      const resumedFrame = await gardenCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
      expect(resumedFrame).not.toBe(nextHiddenFrame);
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('a direct Agents bootstrap keeps the route while consuming the one-time ticket', async ({ browser }: { browser: Browser }) => {
  const setupContext = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'setup browser context',
    async () => {
      const setupPage = await setupContext.newPage();
      await openReadyControlCenter(setupPage);
      if (process.platform !== 'win32') await setupContext.close();
    },
    process.platform === 'win32' ? [() => setupContext.close()] : [],
  );

  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openControlCenter(page, '/agents');

      await expect(page.getByRole('heading', { level: 1, name: 'Agents', exact: true })).toBeVisible();
      await expect(page).toHaveURL(new URL('/agents', canonicalUrl).href);
      expect(new URL(page.url()).hash).toBe('');

      await navigateTo(page, '/settings');
      await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(new URL('/agents', canonicalUrl).href);
      await page.goForward();
      await expect(page).toHaveURL(new URL('/settings', canonicalUrl).href);
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('skip navigation reaches the real main landmark with the keyboard', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await expect(page.locator('[data-garden-hero]')).toBeVisible();

      await page.keyboard.press('Tab');
      const skipLink = page.getByRole('link', { name: 'Skip to main content', exact: true });
      await expect(skipLink).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('main#main-content')).toBeFocused();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('the stable address copy action writes the current canonical address', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: new URL(canonicalUrl).origin,
      });
      await navigateTo(page, '/settings');

      await page.getByRole('button', { name: 'Copy address', exact: true }).click();
      await expect(page.getByText('Address copied.', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(canonicalUrl);
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('global routing and Agent state remain coherent across pages and a Core restart', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await expect(page.locator('[data-garden-hero]')).toBeVisible();
      await expect(page.getByText('Cognition space', { exact: true })).toBeVisible();
      await expect(page.getByText('Global', { exact: true })).toBeVisible();

      await navigateTo(page, '/agents');
      await agentCard(page, 'codex').getByRole('button', { name: 'Disable', exact: true }).click();
      await page.getByRole('button', { name: 'Re-detect', exact: true }).click();
      const details = agentCard(page, 'codex').getByRole('button', { name: 'View details', exact: true });
      await details.click();
      await expect(page.getByRole('dialog', { name: 'Codex details' })).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(new URL('/agents', canonicalUrl).href);
      await page.reload();
      await expect(agentCard(page, 'codex').getByText('Disabled', { exact: true })).toBeVisible();

      await navigateTo(page, '/data-privacy');
      await expect(page.getByRole('heading', { name: 'External evidence search requests' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Public web fetching' })).toBeVisible();
      await expect(page.getByText('Off', { exact: true })).toHaveCount(10);
      await navigateTo(page, '/system');
      const activityDetails = page.getByRole('button', { name: 'View activity details' }).first();
      await activityDetails.click();
      await expect(page.getByRole('dialog', { name: 'Activity details' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page).toHaveURL(new URL('/system', canonicalUrl).href);
      await expect(page.getByRole('dialog', { name: 'Activity details' })).toHaveCount(0);

      const addressBeforeRestart = canonicalUrl;
      await stopCoreInstance();
      await startCoreInstance();
      expect(canonicalUrl).toBe(addressBeforeRestart);
      await page.reload();
      await expect(
        page.getByRole('heading', {
          level: 1,
          name: 'See the garden—and the health of its roots.',
          exact: true,
        }),
      ).toBeVisible();

      await navigateTo(page, '/');
      await expect(page.locator('[data-garden-hero]')).toBeVisible();
      await expect(page.getByText('Cognition space', { exact: true })).toBeVisible();
      await expect(page.getByText('Global', { exact: true })).toBeVisible();
      await navigateTo(page, '/agents');
      await expect(agentCard(page, 'codex').getByText('Disabled', { exact: true })).toBeVisible();

      await agentCard(page, 'codex').getByRole('button', { name: 'Enable', exact: true }).click();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

const DESKTOP_LAYOUT_WIDTHS = [1024, 1280, 1440, 1512, 1728, 1920] as const;
const DESKTOP_LAYOUT_CONFIGURATIONS = [
  { locale: 'en', theme: 'dawn' },
  { locale: 'zh', theme: 'dawn' },
  { locale: 'en', theme: 'moon' },
  { locale: 'zh', theme: 'moon' },
] as const;

async function verifyDesktopLayoutConfiguration(
  page: Page,
  testInfo: TestInfo,
  configuration: (typeof DESKTOP_LAYOUT_CONFIGURATIONS)[number],
  includeDetailedEvidence: boolean,
): Promise<void> {
  await setInterfaceConfiguration(page, configuration.locale, configuration.theme, '100', 'system');
  await expect(page.locator('html')).toHaveAttribute('data-theme', configuration.theme);

  for (const width of DESKTOP_LAYOUT_WIDTHS) {
    await page.setViewportSize({ width, height: 1000 });
    for (const route of LAYOUT_ROUTES) {
      await navigateTo(page, route.path);
      await expect(
        route.path === '/'
          ? page.locator('[data-garden-hero]')
          : page.getByRole('heading', {
              name: route.heading[configuration.locale],
              exact: true,
            }),
      ).toBeVisible();
      const stateLabel = `${width}/${configuration.locale}/${configuration.theme}${route.path}`;
      await expectLayoutIntegrity(page, stateLabel);
      if (route.path === '/') await expectFixedGardenHeroLines(page, stateLabel);
      if (route.path === '/' && (width === 1024 || width === 1440 || width === 1920)) {
        // Evidence only: these images are reviewed manually and are not
        // auto-approved visual snapshots.
        const screenshotName = `Garden-${width}-${configuration.locale}-${configuration.theme}.png`;
        const screenshotPath = testInfo.outputPath(screenshotName);
        await expect(page.locator('[data-page-stack]')).toHaveCSS('opacity', '1');
        await page.mouse.move(1, 1);
        await page.screenshot({ path: screenshotPath, fullPage: true });
        await testInfo.attach(screenshotName, { path: screenshotPath, contentType: 'image/png' });
      }
      if (includeDetailedEvidence) {
        await expectResponsiveColumns(page, route.path, route.path === '/' ? width <= 1280 : route.path === '/system' ? false : width < 1200);
      }
    }

    if (includeDetailedEvidence && (width === 1024 || width === 1920)) {
      await navigateTo(page, '/agents');
      await agentCard(page, 'codex').getByRole('button', { name: 'View details', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Codex details' })).toBeVisible();
      await expectInspectorGeometry(page, `${width}px`);
      await expectLayoutIntegrity(page, `${width}px Inspector`);
      await page.keyboard.press('Escape');
    }

    if (includeDetailedEvidence && width === 1440) {
      for (const route of [
        { path: '/sources', heading: 'Sources', artifact: 'Sources' },
        { path: '/workshop', heading: 'Cognition Workshop', artifact: 'Workshop' },
        { path: '/hive', heading: 'Cognition Hive', artifact: 'Hive' },
      ] as const) {
        await navigateTo(page, route.path);
        await expect(page.getByRole('heading', { level: 1, name: route.heading, exact: true })).toBeVisible();
        await expectLayoutIntegrity(page, `1440/en/dawn${route.path}`);
        const screenshotName = `${route.artifact}-1440-en-dawn.png`;
        const screenshotPath = testInfo.outputPath(screenshotName);
        await expect(page.locator('[data-page-stack]')).toHaveCSS('opacity', '1');
        await page.mouse.move(1, 1);
        await page.screenshot({ path: screenshotPath, fullPage: true });
        await testInfo.attach(screenshotName, { path: screenshotPath, contentType: 'image/png' });
      }
    }
  }
}

for (const [configurationIndex, configuration] of DESKTOP_LAYOUT_CONFIGURATIONS.entries()) {
  test(`desktop layout matrix stays intact for ${configuration.locale}/${configuration.theme}`, async ({
    browser,
  }: {
    browser: Browser;
  }, testInfo) => {
    const context = await browser.newContext({ locale: 'en-US' });
    await runE2EWithCleanup(
      'layout browser context',
      async () => {
        try {
          const page = await context.newPage();
          await openReadyControlCenter(page);
          await verifyDesktopLayoutConfiguration(page, testInfo, configuration, configurationIndex === 0);
        } finally {
          if (process.platform !== 'win32') await context.close();
        }
      },
      process.platform === 'win32' ? [() => context.close()] : [],
    );
  });
}

test('125% text, system preferences and a 150% effective viewport survive reload and Core restart', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({
    locale: 'en-US',
    colorScheme: 'dark',
    reducedMotion: 'reduce',
    // A 1440px desktop viewport at 150% browser zoom exposes about 960 CSS px.
    viewport: { width: 960, height: 900 },
    deviceScaleFactor: 1.5,
  });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await setInterfaceConfiguration(page, 'en', 'system', '100', 'system');

      expect(await page.evaluate(() => window.devicePixelRatio)).toBe(1.5);
      expect(await page.evaluate(() => window.innerWidth)).toBe(960);
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
      await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
      await page.getByRole('combobox', { name: 'Motion', exact: true }).selectOption('full');
      await expect(page.locator('html')).toHaveAttribute('data-motion', 'full');
      await page.getByRole('combobox', { name: 'Motion', exact: true }).selectOption('system');
      await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
      for (const route of LAYOUT_ROUTES) {
        await navigateTo(page, route.path);
        await expect(
          route.path === '/' ? page.locator('[data-garden-hero]') : page.getByRole('heading', { name: route.heading.en, exact: true }),
        ).toBeVisible();
        await expectLayoutIntegrity(page, `150% scale ${route.path}`);
        if (route.path === '/') {
          await expectFixedGardenHeroLines(page, '150% effective viewport');
        }
        await expect(page.locator('[data-page-stack]')).toHaveCSS('animation-duration', '0.12s');
      }

      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dawn');
      await expect(page.locator('html')).toHaveAttribute('data-motion', 'full');

      await setInterfaceConfiguration(page, 'en', 'moon', '125', 'reduced');
      await page.reload();
      await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
      await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
      await expect(page.locator('html')).toHaveAttribute('data-text-scale', '125');
      for (const route of LAYOUT_ROUTES) {
        await navigateTo(page, route.path);
        await expect(
          route.path === '/' ? page.locator('[data-garden-hero]') : page.getByRole('heading', { name: route.heading.en, exact: true }),
        ).toBeVisible();
        await expectLayoutIntegrity(page, `150% effective viewport + 125% text ${route.path}`);
        if (route.path === '/') {
          await expectFixedGardenHeroLines(page, '150% effective viewport + 125% text');
        }
      }
      await navigateTo(page, '/settings');

      const addressBeforeRestart = canonicalUrl;
      await stopCoreInstance();
      await startCoreInstance();
      expect(canonicalUrl).toBe(addressBeforeRestart);
      await page.reload();
      await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
      await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
      await expect(page.locator('html')).toHaveAttribute('data-text-scale', '125');
      await expectLayoutIntegrity(page, '125% text after Core restart');
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('Chrome at a real 150% browser zoom keeps every product route readable', async () => {
  await withOwnedBrowserProfile(
    'real Chrome 150% profile',
    {
      launch: (profile) =>
        chromium.launchPersistentContext(profile, {
          channel: 'chrome',
          headless: true,
          locale: 'en-US',
          viewport: { width: 1440, height: 900 },
        }),
    },
    async (context) => {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto('chrome://settings/appearance');
      const browserZoom = page.getByRole('combobox').filter({
        has: page.getByRole('option', { name: '150%', exact: true }),
      });
      await browserZoom.selectOption({ label: '150%' });

      await openReadyControlCenter(page);
      expect(
        await page.evaluate(() => ({
          innerWidth: window.innerWidth,
          outerWidth: window.outerWidth,
          devicePixelRatio: window.devicePixelRatio,
          visualScale: window.visualViewport?.scale,
        })),
      ).toEqual({
        innerWidth: 960,
        outerWidth: 1440,
        devicePixelRatio: 1.5,
        visualScale: 1,
      });

      for (const route of LAYOUT_ROUTES) {
        await navigateTo(page, route.path);
        await expect(
          route.path === '/' ? page.locator('[data-garden-hero]') : page.getByRole('heading', { name: route.heading.en, exact: true }),
        ).toBeVisible();
        await expectLayoutIntegrity(page, `real browser 150% ${route.path}`);
        if (route.path === '/') {
          await expectFixedGardenHeroLines(page, 'real browser 150%');
        }
      }
    },
  );
});
