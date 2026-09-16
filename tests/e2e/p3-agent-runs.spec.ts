import { join } from 'node:path';
import { withOwnedBrowserProfile } from './owned-browser-profile';
import {
  codexHome,
  chromium,
  expect,
  expectInspectorGeometry,
  expectLayoutIntegrity,
  expectNoSeriousAccessibilityViolations,
  navigateTo,
  openReadyControlCenter,
  runCodexHook,
  test,
  type Page,
} from './control-center-fixture';

async function createNativeCodexRun(page: Page) {
  await openReadyControlCenter(page, 'en');
  await navigateTo(page, '/data-privacy');

  const captureCard = page.getByRole('listitem').filter({
    has: page.getByRole('heading', { name: 'New conversation capture', exact: true }),
  });
  const contextCard = page.getByRole('listitem').filter({
    has: page.getByRole('heading', { name: 'Context delivery', exact: true }),
  });
  await captureCard.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(captureCard.getByText('On', { exact: true })).toBeVisible();
  await contextCard.getByRole('button', { name: 'Codex · Turn on', exact: true }).click();
  await expect(contextCard.getByText('On', { exact: true })).toBeVisible();

  const hookResult = await runCodexHook(
    {
      session_id: 'p3-e2e-native-session',
      turn_id: 'p3-e2e-native-turn',
      transcript_path: join(codexHome, 'unused-transcript.jsonl'),
      cwd: join(codexHome, 'isolated-workspace'),
      hook_event_name: 'UserPromptSubmit',
      model: 'synthetic-e2e',
      permission_mode: 'default',
      prompt: 'Synthetic P3 Run history prompt.',
    },
    'p3-e2e-hook-request',
  );
  expect(hookResult).toMatchObject({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: expect.stringMatching(/^\[Sapilume control\] runId=[0-9a-f-]+; baseExposureId=[0-9a-f-]+; tool=request_run_context$/u),
    },
  });

  await contextCard.getByRole('button', { name: 'Codex · Turn off', exact: true }).click();
  await expect(contextCard.getByText('Off', { exact: true })).toBeVisible();
  await navigateTo(page, '/agents');
  await page.getByRole('tab', { name: 'Runs', exact: true }).click();
  await expect(page).toHaveURL(/\/agents\?tab=runs$/u);
  const archive = page.getByRole('region', { name: 'Run archive', exact: true });
  const runRow = archive.getByRole('button', { name: /Codex/u });
  await expect(runRow).toBeVisible();
  await expect(runRow.getByText('Open', { exact: true })).toBeVisible();
  await expect(runRow.getByText('Context empty', { exact: true })).toBeVisible();
  return { archive, runRow };
}

async function setInspectorLocale(page: Page, locale: 'en' | 'zh'): Promise<void> {
  const current = await page.locator('html').getAttribute('lang');
  if (current !== locale) await page.getByRole('button', { name: locale === 'en' ? 'English' : '中文', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

async function setInspectorTheme(page: Page, locale: 'en' | 'zh', theme: 'dawn' | 'moon'): Promise<void> {
  if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
    await page
      .getByRole('dialog')
      .getByRole('button', { name: locale === 'en' ? 'Theme' : '主题', exact: true })
      .click();
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

test('reads, controls, annotates and deletes one real native Codex Run through production Core, SQLite, HTTP and Web', async ({ page }) => {
  const { archive, runRow } = await createNativeCodexRun(page);
  expect(await archive.getByRole('listitem').count()).toBeLessThanOrEqual(50);

  await runRow.click();
  await expect(page).toHaveURL(/\/agents\?tab=runs&inspect=agent-run&runId=[0-9a-f-]+$/u);
  await expect(
    page.getByText('This is a user-turn coordination record, not a cross-turn task or proof of external Agent success.', { exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/agents\?tab=runs$/u);
  await expect(runRow).toBeFocused();
  await runRow.click();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
  const configurations = [
    { locale: 'en', theme: 'dawn' },
    { locale: 'zh', theme: 'dawn' },
    { locale: 'en', theme: 'moon' },
    { locale: 'zh', theme: 'moon' },
  ] as const;
  for (const configuration of configurations) {
    await setInspectorLocale(page, configuration.locale);
    await setInspectorTheme(page, configuration.locale, configuration.theme);
    for (const width of [1024, 1280, 1440, 1728, 1920] as const) {
      await page.setViewportSize({ width, height: 1000 });
      await expectInspectorGeometry(page, `Run Inspector ${width}/${configuration.locale}/${configuration.theme}`);
      await expectLayoutIntegrity(page, `Run Inspector ${width}/${configuration.locale}/${configuration.theme}`);
    }
    await expectNoSeriousAccessibilityViolations(page, `Run Inspector ${configuration.locale}/${configuration.theme}`);
  }

  await setInspectorLocale(page, 'en');
  await setInspectorTheme(page, 'en', 'dawn');
  const exposure = page.getByRole('button', { name: '#1 · Initial Context', exact: true });
  await exposure.focus();
  await page.keyboard.press('Enter');
  await expect(exposure).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'View exact Context basis', exact: true }).click();
  await expect(page.getByText(/Frozen Context · [0-9a-f-]+/u)).toBeVisible();

  const suggestion = page.getByText('Current suggestion', { exact: true }).locator('..');
  await expect(suggestion).toContainText('The current Agent connection or Context delivery permission is unavailable.');
  await expect(suggestion.getByRole('link', { name: 'Review the relevant settings or evidence', exact: true })).toHaveAttribute('href', '/data-privacy');
  await suggestion.getByRole('button', { name: 'Dismiss this suggestion type', exact: true }).click();
  await expect(page.getByText('Current suggestion', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Request external Agent stop', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'UNSUPPORTED_BY_CONNECTOR' })).toBeVisible();
  await page.getByRole('button', { name: 'End Sapilume coordination', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'USER_END_COORDINATION' })).toBeVisible();

  await page.getByRole('button', { name: 'Record feedback', exact: true }).click();
  const feedbackTarget = page.getByRole('combobox', { name: 'Feedback target', exact: true });
  const feedbackText = page.getByRole('textbox', { name: 'Feedback text', exact: true });
  await expect(feedbackTarget).not.toHaveValue('');
  await expect(feedbackTarget.locator('option:checked')).toContainText('#1 · Initial Context');
  await feedbackText.fill('Keep the exact evidence boundary visible.');
  await setInspectorTheme(page, 'en', 'moon');
  await page.getByRole('button', { name: '中文', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh');
  await expect(page.getByRole('textbox', { name: '反馈内容', exact: true })).toHaveValue('Keep the exact evidence boundary visible.');
  await expect(page.getByRole('combobox', { name: '反馈目标', exact: true })).not.toHaveValue('');
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await page.getByRole('button', { name: 'Save to Sources and link to run', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved as a local Source' })).toBeVisible();

  const feedbackFact = page.getByText('USER_FEEDBACK', { exact: true }).locator('..');
  const exactSource = feedbackFact.getByRole('button', { name: 'Open exact Source evidence', exact: true });
  await expect(exactSource).toBeVisible();
  await exactSource.click();
  await expect(page).toHaveURL(/\/sources\?.*inspect=source.*evidenceSpanId=/u);
  await page.goBack();
  await expect(page.getByRole('dialog', { name: 'Run details', exact: true })).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/agents\?tab=runs$/u);
  await expect(runRow.getByText('1 feedback note', { exact: true })).toBeVisible();
  await runRow.click();
  await page.getByRole('button', { name: 'Preview deletion', exact: true }).click();
  const deletion = page.getByRole('dialog', { name: 'Delete run record', exact: true });
  await expect(deletion.getByText('Sources and cognition remain by default.', { exact: false })).toHaveCount(0);
  await expect(deletion.getByText('Retained sources', { exact: true })).toBeVisible();
  await deletion.getByRole('button', { name: 'Delete run record', exact: true }).click();

  await expect(archive.getByRole('button', { name: /Codex/u })).toHaveCount(0);
  await expect(archive.getByRole('heading', { name: 'Run archive', exact: true })).toBeFocused();
  await expect(archive.getByText('New turns will appear here after capture or Context is enabled for an agent.', { exact: true })).toBeVisible();
  await navigateTo(page, '/sources');
  await expect(page.getByRole('button', { name: /Run feedback/u })).toBeVisible();
});

test('records a specific outcome through the real Run Inspector and Source owner', async ({ page }) => {
  const { runRow } = await createNativeCodexRun(page);
  await runRow.click();
  await page.getByRole('button', { name: 'Record feedback', exact: true }).click();
  await page.getByRole('combobox', { name: 'Feedback type', exact: true }).selectOption('TYPED');
  await page.getByRole('combobox', { name: 'Context helpfulness', exact: true }).selectOption('NOT_HELPFUL');
  await page.getByRole('combobox', { name: 'Task outcome', exact: true }).selectOption('PARTIAL');
  await page.getByRole('textbox', { name: 'Feedback text', exact: true }).fill('The task needed one more source.');
  await page.getByRole('button', { name: 'Save to Sources and link to run', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved as a local Source' })).toBeVisible();
  const feedbackFact = page.getByText('USER_FEEDBACK', { exact: true }).locator('..');
  await feedbackFact.getByRole('button', { name: 'Open exact Source evidence', exact: true }).click();
  await expect(page).toHaveURL(/\/sources\?.*inspect=source.*evidenceSpanId=/u);
  await expect(page.getByText('The task needed one more source.', { exact: false })).toBeVisible();
});

test('real Chrome at 150% browser zoom keeps the Run archive and Inspector readable', async () => {
  await withOwnedBrowserProfile(
    'P3 Run real Chrome 150% profile',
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

      const { runRow } = await createNativeCodexRun(page);
      expect(
        await page.evaluate(() => ({
          innerWidth: window.innerWidth,
          outerWidth: window.outerWidth,
          devicePixelRatio: window.devicePixelRatio,
          visualScale: window.visualViewport?.scale,
        })),
      ).toEqual({ innerWidth: 960, outerWidth: 1440, devicePixelRatio: 1.5, visualScale: 1 });
      await expectLayoutIntegrity(page, 'real browser 150% Run archive');
      await runRow.click();
      await expectInspectorGeometry(page, 'real browser 150% Run Inspector');
      await expectLayoutIntegrity(page, 'real browser 150% Run Inspector');
      await expectNoSeriousAccessibilityViolations(page, 'real browser 150% Run Inspector');
    },
  );
});
