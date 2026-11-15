import { join } from 'node:path';
import { openReadonlyDatabase } from '../../apps/core/dist/composition/readonly-database-platform-policy.js';
import { loopbackHttp } from '../../apps/core/src/test-support/core-start-fixture.js';
import {
  canonicalUrl,
  dataDir,
  expect,
  navigateTo,
  openReadyControlCenter,
  type Page,
  seedExternalEvidenceModel,
  seedRobotsFetch,
  stopCoreInstance,
  test,
  waitForRobotsFetchEvent,
} from './control-center-fixture';

async function preparePublicFetch(page: Page) {
  await openReadyControlCenter(page, 'en');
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
  return query;
}

for (const holdBody of [false, true])
  test(`pathological robots in real Core: ${holdBody ? 'abort accepted fetch on close' : 'responsive readable Source consumer'}`, async ({ page }) => {
    test.setTimeout(90_000);
    const query = await preparePublicFetch(page);
    await seedRobotsFetch(holdBody);
    const progress = Promise.all([
      waitForRobotsFetchEvent('robots-response').then(async (message) => {
        expect(message.contentBytes).toBe(68);
        const target = new URL(canonicalUrl);
        const started = performance.now();
        const response = await loopbackHttp({
          port: Number(target.port),
          path: '/health/live',
          headers: { host: target.host },
          deadlineMs: 1000,
        });
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toMatchObject({ status: 'ok' });
        return performance.now() - started;
      }),
      waitForRobotsFetchEvent('robots-fetch-body'),
    ]);
    // Attach rejection handlers immediately; the same promises remain asserted below.
    void progress.catch(() => undefined);
    const aborted = holdBody ? waitForRobotsFetchEvent('robots-fetch-aborted') : null;
    void aborted?.catch(() => undefined);
    await query.getByRole('button', { name: 'Start public evidence search' }).click();
    const [healthMs] = await progress;
    if (holdBody) await Promise.all([stopCoreInstance(), aborted]);
    else {
      const refresh = query.getByRole('button', { name: 'Refresh search status' });
      await expect
        .poll(
          async () => {
            await refresh.click();
            return query.textContent();
          },
          { timeout: 30_000 },
        )
        .toContain('Search status: Execution completed');
      await expect(query).toContainText('Readable Sources 1');
      await expect(query).toContainText('Evidence gap: Qualifying material found');
      await page.getByRole('button', { name: 'Close details' }).click();
      await navigateTo(page, '/sources');
      await page.getByRole('combobox').first().selectOption('WEB');
      await page.getByRole('button', { name: /Public maintenance report/u }).click();
      await expect(page.getByRole('dialog')).toContainText('Readable public maintenance evidence.');
      await stopCoreInstance();
    }
    const database = openReadonlyDatabase(join(dataDir, 'sapilume.db'), 1000);
    try {
      expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_web_source_receipts')).toEqual({ count: holdBody ? 0 : 1 });
    } finally {
      database.close();
    }
    console.info('ROBOTS_CORE', JSON.stringify({ holdBody, robotsBytes: 68, pathCharacters: 301, healthMs, readableSources: holdBody ? 0 : 1 }));
  });
