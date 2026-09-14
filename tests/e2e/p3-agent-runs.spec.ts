import { join } from 'node:path';
import { codexHome, expect, navigateTo, openReadyControlCenter, runCodexHook, test } from './control-center-fixture';

test('controls, records feedback for and deletes one real native Codex Run through production Core, SQLite, HTTP, and Web', async ({ page }) => {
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
  await expect(runRow.getByText('EMPTY', { exact: true })).toBeVisible();

  await runRow.click();
  await expect(
    page.getByText('This is a user-turn coordination record, not a cross-turn task or proof of external Agent success.', { exact: true }),
  ).toBeVisible();

  const suggestion = page.getByText('Current suggestion', { exact: true }).locator('..');
  await expect(suggestion).toContainText('The current Agent connection or Context delivery permission is unavailable.');
  await expect(suggestion.getByRole('link', { name: 'Review the relevant settings or evidence', exact: true })).toHaveAttribute('href', '/data-privacy');
  await suggestion.getByRole('button', { name: 'Dismiss this suggestion type', exact: true }).click();
  await expect(page.getByText('Current suggestion', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Request external Agent stop', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'UNSUPPORTED_BY_CONNECTOR' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'End Sapilume coordination', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'End Sapilume coordination', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'USER_END_COORDINATION' })).toBeVisible();

  await page.getByRole('button', { name: 'Record feedback', exact: true }).click();
  const feedbackTarget = page.getByRole('combobox', { name: 'Feedback target', exact: true });
  await expect(feedbackTarget).not.toHaveValue('');
  await expect(feedbackTarget.locator('option:checked')).toContainText('#1 · INITIAL');
  await page.getByRole('textbox', { name: 'Feedback text', exact: true }).fill('Keep the exact evidence boundary visible.');
  await page.getByRole('button', { name: 'Save to Sources and link to run', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved as a local Source' })).toBeVisible();

  await page.getByRole('button', { name: 'Preview deletion', exact: true }).click();
  const deletion = page.getByRole('dialog', { name: 'Delete run record', exact: true });
  await expect(deletion.getByText('Sources and cognition remain by default.', { exact: false })).toHaveCount(0);
  await expect(deletion.getByText('Retained sources', { exact: true })).toBeVisible();
  await deletion.getByRole('button', { name: 'Delete run record', exact: true }).click();

  await expect(archive.getByRole('button', { name: /Codex/u })).toHaveCount(0);
  await expect(archive.getByText('New turns will appear here after capture or Context is enabled for an agent.', { exact: true })).toBeVisible();

  await navigateTo(page, '/sources');
  await expect(page.getByRole('button', { name: /Run feedback/u })).toBeVisible();
});
