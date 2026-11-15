import { join } from 'node:path';
import { openReadonlyDatabase } from '../../apps/core/dist/composition/readonly-database-platform-policy.js';
import {
  codexHome,
  crashCoreInstance,
  dataDir,
  expect,
  navigateTo,
  openControlCenter,
  openReadyControlCenter,
  runCodexHook,
  seedExternalEvidenceModel,
  startCoreInstance,
  test,
} from './control-center-fixture';

test('first use, Agent capture, model-backed public evidence, abrupt restart and backup restore keep readable Sources', async ({ page }) => {
  test.setTimeout(180_000);
  await openReadyControlCenter(page, 'en');
  await navigateTo(page, '/data-privacy');
  const captureCard = page.getByRole('listitem').filter({
    has: page.getByRole('heading', { name: 'New conversation capture', exact: true }),
  });
  await captureCard.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(captureCard.getByText('On', { exact: true })).toBeVisible();
  await runCodexHook(
    {
      session_id: 'p5-unified-e2e-session',
      turn_id: 'p5-unified-e2e-turn',
      transcript_path: join(codexHome, 'unused-transcript.jsonl'),
      cwd: join(codexHome, 'isolated-workspace'),
      hook_event_name: 'UserPromptSubmit',
      model: 'synthetic-e2e',
      permission_mode: 'default',
      prompt: 'Check public maintenance evidence before choosing a production dependency.',
    },
    'p5-unified-e2e-capture',
  );
  await seedExternalEvidenceModel();
  await navigateTo(page, '/workshop');

  const editor = page.getByRole('region', { name: 'Judgment standard', exact: true });
  await editor.getByRole('button', { name: 'Enable judgment standards' }).click();
  await editor
    .getByRole('textbox', { name: 'Your exact normative wording' })
    .fill('Check public maintenance evidence before choosing a production dependency.');
  await editor.getByRole('textbox', { name: 'Decision domain' }).fill('dependency choices');
  await editor.getByRole('textbox', { name: 'Situation' }).fill('Choosing a production dependency');
  await editor.getByRole('textbox', { name: 'Required cues (one per line)' }).fill('maintenance history');
  await editor.getByRole('textbox', { name: 'What to do' }).fill('Check primary maintenance records.');
  await editor.getByRole('textbox', { name: 'Evidence requirement' }).fill('Use a primary public maintenance record.');
  await editor.getByRole('checkbox', { name: 'User command' }).uncheck();
  await editor.getByRole('checkbox', { name: 'Public web document' }).check();
  await editor.getByRole('textbox', { name: 'Scope summary' }).fill('Production dependency choices');
  await editor.getByRole('textbox', { name: 'Activities (one per line)' }).fill('software design');
  await editor.getByRole('textbox', { name: 'Objects (one per line)' }).fill('dependencies');
  await editor.getByRole('checkbox', { name: 'The exact wording covers the material applicability above' }).check();
  await editor.getByRole('button', { name: 'Save judgment standard' }).click();
  await expect(editor.getByRole('status')).toContainText('Judgment standard saved');

  await navigateTo(page, '/settings');
  await page.getByRole('button', { name: 'Enable automatic search' }).click();
  const setup = page.getByRole('region', { name: 'Tavily external evidence setup' });
  await setup.getByRole('checkbox', { name: 'Enable profile (not disclosure authorization)' }).check();
  await setup.getByLabel('API key 1').fill('tvly-synthetic-browser-key-00000001');
  await setup.getByRole('button', { name: 'Save profile' }).click();
  await setup.getByRole('button', { name: 'Check allowance with Tavily' }).click();
  await expect(setup.getByRole('status')).toContainText('Verified balance: default 1000 credits');
  await setup.getByRole('combobox', { name: 'Retention' }).selectOption('EXCERPT');
  await setup.getByRole('textbox', { name: /In your own words, approve/u }).fill('I approve public maintenance evidence search and readable excerpts.');
  await setup.getByRole('button', { name: 'Save separate authorization' }).click();
  await expect(setup).toContainText('Authorization saved. Start exact queries explicitly.');

  await navigateTo(page, '/hive');
  await page.getByRole('button', { name: /Check public maintenance evidence before choosing a production dependency/u }).click();
  const inspector = page.getByRole('dialog', { name: 'Cognition Hive' });
  const query = inspector.getByRole('region', { name: 'Prepare a public evidence query' });
  await query.getByRole('textbox', { name: 'Your explicit request (saved exactly)' }).fill('Please search public maintenance evidence for this dependency.');
  await query
    .getByRole('textbox', { name: 'Minimal public question (stored only in Cognition)' })
    .fill('dependency choices primary public maintenance records');
  await query.getByRole('checkbox', { name: 'I confirm this question can be sent publicly and contains no private content' }).check();
  await query.getByRole('button', { name: 'Prepare locally only' }).click();
  await expect(query).toContainText('Local query prepared; no request was sent and no charge occurred.');
  await expect(query).toContainText('Current authorization, provider allowance and product budget admit starting');
  await query.getByRole('button', { name: 'Start public evidence search' }).click();

  const refresh = query.getByRole('button', { name: 'Refresh search status' });
  await expect(refresh).toBeVisible();
  await expect
    .poll(
      async () => {
        await refresh.click();
        return await query.textContent();
      },
      { timeout: 45_000 },
    )
    .toContain('Search status: Execution completed');
  await expect(query).toContainText('Readable Sources 1');
  await expect(query).toContainText('Evidence gap: Qualifying material found');
  await expect(query.getByRole('list', { name: 'Search results and fetch receipts' })).toContainText('Public maintenance report');
  await expect(query.getByRole('list', { name: 'Search results and fetch receipts' })).toContainText('fetched at execution');

  await page.getByRole('button', { name: 'Close details' }).click();
  await navigateTo(page, '/sources');
  await page.getByRole('combobox').first().selectOption('WEB');
  await page.getByRole('button', { name: /Public maintenance report/u }).click();
  await expect(page.getByRole('dialog')).toContainText('Readable public maintenance evidence.');
  await page.getByRole('button', { name: 'Close details' }).click();

  const databasePath = join(dataDir, 'sapilume.db');
  await crashCoreInstance();
  const database = openReadonlyDatabase(databasePath, 1_000);
  try {
    expect(database.get<{ status: string }>("SELECT status FROM se_connector_inbox WHERE bridge_request_id = 'p5-unified-e2e-capture'")).toEqual({
      status: 'committed',
    });
    expect(
      database.get<{ source_kind: string; revision_kind: string }>(
        `SELECT source_kind, revision_kind FROM se_sources
         JOIN se_source_revisions USING (source_id)
         WHERE native_session_id = 'p5-unified-e2e-session'`,
      ),
    ).toEqual({ source_kind: 'AGENT_CONVERSATION', revision_kind: 'USER_PROMPT_SUBMITTED' });
    expect(database.get<{ status: string }>('SELECT status FROM se_external_search_operations ORDER BY operation_seq DESC LIMIT 1')).toEqual({
      status: 'COMPLETED',
    });
    const attempt = database.get<{ state: string; model_settlement_json: string }>(
      'SELECT state, model_settlement_json FROM cg_external_evidence_relation_attempts ORDER BY settled_at_ms DESC LIMIT 1',
    );
    expect(attempt?.state).toBe('SUCCEEDED');
    expect(JSON.parse(attempt!.model_settlement_json)).toMatchObject({ state: 'COMPLETED' });
  } finally {
    database.close();
  }

  await startCoreInstance();
  await openControlCenter(page, '/sources');
  await page.getByRole('combobox').first().selectOption('WEB');
  await expect(page.getByRole('button', { name: /Public maintenance report/u })).toBeVisible();

  await navigateTo(page, '/settings');
  const fileLimit = page.locator('[data-configuration-key="file.max_size_mib"]');
  await fileLimit.getByRole('spinbutton', { name: 'File import limit' }).fill('5');
  await fileLimit.getByRole('button', { name: 'Check & save', exact: true }).click();
  await navigateTo(page, '/data-privacy');
  await page.getByRole('button', { name: 'Create backup', exact: true }).click();
  const createdPath = page.locator('code', { hasText: '.sapbk' });
  await expect(createdPath).toBeVisible();
  const backupPath = (await createdPath.textContent()) as string;

  await navigateTo(page, '/settings');
  await fileLimit.getByRole('spinbutton', { name: 'File import limit' }).fill('7');
  await fileLimit.getByRole('button', { name: 'Check & save', exact: true }).click();
  await navigateTo(page, '/data-privacy');
  await page.getByRole('textbox', { name: 'Backup file path (.sapbk)' }).fill(backupPath);
  await page.getByRole('button', { name: 'Restore from backup', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm restore', exact: true }).click();
  await expect(page.getByText('Restore complete.')).toBeVisible();

  await navigateTo(page, '/settings');
  await expect(fileLimit.getByRole('spinbutton', { name: 'File import limit' })).toHaveValue('5');
  await navigateTo(page, '/sources');
  await page.getByRole('combobox').first().selectOption('WEB');
  await page.getByRole('button', { name: /Public maintenance report/u }).click();
  await expect(page.getByRole('dialog')).toContainText('Readable public maintenance evidence.');
  const restoredDatabase = openReadonlyDatabase(databasePath, 1_000);
  try {
    expect(restoredDatabase.get<{ count: number }>("SELECT count(*) AS count FROM se_sources WHERE native_session_id = 'p5-unified-e2e-session'")?.count).toBe(
      1,
    );
    expect(restoredDatabase.get<{ count: number }>('SELECT count(*) AS count FROM dl_external_search_authorizations')?.count).toBe(0);
    expect(restoredDatabase.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch).toBe(1);
  } finally {
    restoredDatabase.close();
  }
  await page.getByRole('button', { name: 'Close details' }).click();
  await navigateTo(page, '/settings');
  const restoredSetup = page.getByRole('region', { name: 'Tavily external evidence setup' });
  await expect(restoredSetup.getByRole('list', { name: 'Saved credential slots' })).toContainText('needs rebind');
  await restoredSetup.getByRole('checkbox', { name: 'Enable profile (not disclosure authorization)' }).check();
  await restoredSetup.getByLabel('API key 1').fill('tvly-synthetic-browser-key-00000001');
  await restoredSetup.getByRole('button', { name: 'Save profile' }).click();
  await expect(restoredSetup.getByRole('list', { name: 'Saved credential slots' })).toContainText('ready');
  await restoredSetup.getByRole('button', { name: 'Check allowance with Tavily' }).click();
  await expect(restoredSetup.getByRole('status')).toContainText('Verified balance: default 1000 credits');
  await restoredSetup.getByRole('textbox', { name: /In your own words, approve/u }).fill('I approve a new search authorization after this restore.');
  await restoredSetup.getByRole('button', { name: 'Save separate authorization' }).click();
  await expect(restoredSetup).toContainText('Authorization saved. Start exact queries explicitly.');
});
