import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import { interpretDecisionSituation } from '../../apps/core/dist/modules/context/decision-situation.js';
import { selectDecisionSupport } from '../../apps/core/dist/modules/context/decision-support-selection.js';
import {
  type CorrectJudgmentStandardRequest,
  type JudgmentStandardCommandResponse,
  type JudgmentStandardViewResponse,
} from '../../apps/core/src/adapters/loopback-http/contracts/judgment.js';
import { openControlCenter } from '../../apps/core/src/composition/control-center-launcher.js';
import type { coreRuntimePlatformPolicyFor } from '../../apps/core/src/composition/core-runtime-platform-policy.js';
import type { RunningCore } from '../../apps/core/src/composition/root.js';
import { loopbackHttp } from '../../apps/core/src/test-support/core-start-fixture.js';
import { judgmentHttpPayload, startJudgmentHttpFixture } from '../../apps/core/src/test-support/judgment-http-fixture.js';

const productionPlatformPolicy = (await import('../../apps/core/dist/composition/core-runtime-platform-policy.js'))
  .coreRuntimePlatformPolicyFor as unknown as typeof coreRuntimePlatformPolicyFor;
const roots: string[] = [],
  cores: RunningCore[] = [];
test.afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of cores.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0).reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'judgment temporal browser cleanup failed');
});

type TemporalValidity = JudgmentStandardViewResponse['temporalValidity'];
const anchor = 2_000_000_000_001;
const cases: ReadonlyArray<{ validity: TemporalValidity; instants: ReadonlyArray<readonly [number, boolean]> }> = [
  {
    validity: { kind: 'STANDING' },
    instants: [
      [anchor - 1, true],
      [anchor, true],
      [anchor + 1001, true],
    ],
  },
  {
    validity: { kind: 'EFFECTIVE_FROM', effectiveFromMs: anchor },
    instants: [
      [anchor - 1, false],
      [anchor, true],
      [anchor + 1, true],
    ],
  },
  {
    validity: { kind: 'EXPIRES_AT', expiresAtMs: anchor },
    instants: [
      [anchor - 1, true],
      [anchor, false],
      [anchor + 1, false],
    ],
  },
  {
    validity: { kind: 'EFFECTIVE_DURING', effectiveFromMs: anchor, expiresAtMs: anchor + 1000 },
    instants: [
      [anchor - 1, false],
      [anchor, true],
      [anchor + 1, true],
      [anchor + 999, true],
      [anchor + 1000, false],
      [anchor + 1001, false],
    ],
  },
];

async function fixture(page: Page) {
  const f = await startJudgmentHttpFixture(
    roots,
    cores,
    {
      async request() {
        throw new Error('EXTERNAL_NETWORK_FORBIDDEN');
      },
    },
    async () => {
      throw new Error('REMOTE_MODEL_FORBIDDEN');
    },
    fileURLToPath(new URL('../../apps/control-center/dist/', import.meta.url)),
    undefined,
    productionPlatformPolicy(process.platform === 'win32' ? 'windows' : 'macos'),
  );
  f.core.stack.userControl.acknowledgeBookmark();
  f.core.stack.userControl.completeOnboarding('en');
  await page.context().route('**/*', (route) => (new URL(route.request().url()).origin === new URL(f.core.url).origin ? route.continue() : route.abort()));
  const post = (path: string, body: unknown) =>
    loopbackHttp({ port: f.core.port, path, method: 'POST', headers: f.commandHeaders, body: JSON.stringify(body) });
  const settings = await post('/api/v1/p5/settings', {
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
  });
  expect(settings.status, settings.body).toBe(200);
  const create = async (temporalValidity: TemporalValidity) => {
    const result = await post('/api/v1/cognition/judgment-standards', {
      commandId: randomUUID(),
      normativeText: 'I check maintenance history and exit cost when choosing a production dependency.',
      payload: judgmentHttpPayload,
      temporalValidity,
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    });
    expect(result.status, result.body).toBe(200);
    return (JSON.parse(result.body) as JudgmentStandardCommandResponse).standard;
  };
  const read = async (id: string): Promise<JudgmentStandardViewResponse> => {
    const result = await loopbackHttp({ port: f.core.port, path: `/api/v1/cognition/judgment-standards/${id}`, method: 'GET', headers: f.readHeaders });
    expect(result.status, result.body).toBe(200);
    return JSON.parse(result.body) as JudgmentStandardViewResponse;
  };
  const open = async (id?: string) => {
    const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
    const url = new URL(opened.openUrl);
    url.pathname = id === undefined ? '/workshop' : '/hive';
    if (id !== undefined) {
      url.searchParams.set('inspect', 'cognition');
      url.searchParams.set('cognitionId', id);
    }
    await page.goto(url.href);
    await expect(page.getByRole('textbox', { name: 'Your exact normative wording', exact: true })).toBeVisible();
  };
  return { ...f, post, create, read, open };
}

function expectSqlTime(core: RunningCore, view: JudgmentStandardViewResponse, validity: TemporalValidity) {
  const row = core.stack.db.get<{ temporal_validity: string; effective_from_ms: number | null; expires_at_ms: number | null }>(
    'SELECT temporal_validity, effective_from_ms, expires_at_ms FROM cg_revisions WHERE cognitive_revision_id = ?',
    view.revisionId,
  );
  expect(row).toEqual({
    temporal_validity: validity.kind,
    effective_from_ms: 'effectiveFromMs' in validity ? validity.effectiveFromMs : null,
    expires_at_ms: 'expiresAtMs' in validity ? validity.expiresAtMs : null,
  });
}

function expectContextTime(view: JudgmentStandardViewResponse, instants: ReadonlyArray<readonly [number, boolean]>) {
  const taskText = 'Should I choose a production dependency A or B? Check maintenance history and exit cost for dependency choices.';
  const situation = interpretDecisionSituation(taskText);
  expect(situation.gateResult).toBe('ELIGIBLE_EXPLICIT');
  expect(view.projection.eligibility).toBe('ELIGIBLE');
  for (const [generatedAtMs, eligible] of instants) {
    const selected = selectDecisionSupport({
      taskText,
      situation,
      standards: [view],
      relations: [],
      maxChars: 12_000,
      generatedAtMs,
      cadence: 'NORMAL',
      expressionDepth: 'EXPANDED',
    });
    expect(selected.shortlistRevisionIds, `${view.temporalValidity.kind} at ${generatedAtMs}`).toEqual(eligible ? [view.revisionId] : []);
    expect(selected.block?.standards.map((standard) => standard.revisionId) ?? []).toEqual(eligible ? [view.revisionId] : []);
  }
}

async function correctText(page: Page, id: string, text: string) {
  await page.getByRole('textbox', { name: 'Your exact normative wording', exact: true }).fill(text);
  const response = page.waitForResponse((result) => result.url().endsWith(`/judgment-standards/${id}/corrections`) && result.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save new revision', exact: true }).click();
  const result = await response;
  expect(result.status()).toBe(200);
  return {
    command: result.request().postDataJSON() as CorrectJudgmentStandardRequest,
    standard: ((await result.json()) as JudgmentStandardCommandResponse).standard,
  };
}

for (const { validity, instants } of cases) {
  test(`${validity.kind} text-only correction preserves HTTP, SQLite and Context boundaries after reload`, async ({ page }) => {
    const f = await fixture(page);
    const original = await f.create(validity);
    expectSqlTime(f.core, original, validity);
    expectContextTime(original, instants);
    await f.open(original.cognitionId);
    const first = await correctText(page, original.cognitionId, 'I always check maintenance history and exit cost before choosing a production dependency.');
    expect(first.command).toMatchObject({
      expectedRevisionId: original.revisionId,
      temporalValidity: validity,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    });
    const current = await f.read(original.cognitionId);
    expect(current).toMatchObject({ revisionNo: 2, revisionId: first.standard.revisionId, temporalValidity: validity, payload: original.payload });
    expectSqlTime(f.core, current, validity);
    expectSqlTime(f.core, original, validity);
    expectContextTime(current, instants);
    await page.reload();
    const second = await correctText(page, original.cognitionId, 'I always check maintenance history and exit cost before each production dependency choice.');
    expect(second.command).toMatchObject({ expectedRevisionId: current.revisionId, temporalValidity: validity });
    const reloaded = await f.read(original.cognitionId);
    expect(reloaded).toMatchObject({ revisionNo: 3, revisionId: second.standard.revisionId, temporalValidity: validity, payload: original.payload });
    expectSqlTime(f.core, reloaded, validity);
    expectContextTime(reloaded, instants);
  });
}

test('a committed correction with a lost response retries the same key and temporal payload exactly once', async ({ page }) => {
  const f = await fixture(page);
  const validity: TemporalValidity = { kind: 'EFFECTIVE_DURING', effectiveFromMs: anchor, expiresAtMs: anchor + 1000 };
  const original = await f.create(validity);
  await f.open(original.cognitionId);
  const commands: CorrectJudgmentStandardRequest[] = [];
  await page.route(`**/judgment-standards/${original.cognitionId}/corrections`, async (route) => {
    commands.push(route.request().postDataJSON() as CorrectJudgmentStandardRequest);
    const result = await route.fetch();
    expect(result.status()).toBe(200);
    if (commands.length === 1) await route.abort('failed');
    else await route.fulfill({ response: result });
  });
  await page.getByRole('textbox', { name: 'Your exact normative wording', exact: true }).fill('I always check maintenance history and exit cost.');
  const save = page.getByRole('button', { name: 'Save new revision', exact: true });
  await save.click();
  await expect(page.getByRole('alert').filter({ hasText: 'The command outcome is unknown' })).toContainText(
    'The connection ended before the result was confirmed. The command outcome is unknown; check the current state before retrying.',
  );
  expect((await f.read(original.cognitionId)).revisionNo).toBe(2);
  const replay = page.waitForResponse((result) => result.url().endsWith(`/judgment-standards/${original.cognitionId}/corrections`));
  await save.click();
  const response = await replay;
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ created: false });
  await expect(
    page.getByRole('dialog', { name: 'Cognition Hive', exact: true }).getByText('I always check maintenance history and exit cost.', { exact: true }).first(),
  ).toBeVisible();
  expect(commands).toHaveLength(2);
  expect(commands[1]).toEqual(commands[0]);
  expect(commands[0]?.temporalValidity).toEqual(validity);
  const current = await f.read(original.cognitionId);
  expect(current).toMatchObject({ revisionNo: 2, temporalValidity: validity });
  expectSqlTime(f.core, current, validity);
});

test('an explicit temporal change remains legal and a stale editor cannot overwrite it', async ({ page }) => {
  const f = await fixture(page);
  const original = await f.create({ kind: 'EXPIRES_AT', expiresAtMs: anchor });
  await f.open(original.cognitionId);
  const validity: TemporalValidity = { kind: 'EFFECTIVE_DURING', effectiveFromMs: anchor - 1, expiresAtMs: anchor + 1 };
  const command: CorrectJudgmentStandardRequest = {
    commandId: randomUUID(),
    normativeText: original.normativeText,
    expectedRevisionId: original.revisionId,
    relation: 'REFINES',
    payload: original.payload,
    temporalValidity: validity,
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  };
  const path = `/api/v1/cognition/judgment-standards/${original.cognitionId}/corrections`;
  const changed = await f.post(path, command);
  expect(changed.status, changed.body).toBe(200);
  expect((await f.read(original.cognitionId)).temporalValidity).toEqual(validity);
  const conflict = await f.post(path, { ...command, temporalValidity: { kind: 'STANDING' } });
  expect(conflict.status).toBe(409);
  expect(JSON.parse(conflict.body)).toMatchObject({ error: { code: 'JUDGMENT_STANDARD_COMMAND_CONFLICT' } });
  await page.getByRole('textbox', { name: 'Your exact normative wording', exact: true }).fill('I check all release histories before each dependency choice.');
  const stale = page.waitForResponse((result) => result.url().endsWith(path) && result.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save new revision', exact: true }).click();
  const response = await stale;
  expect(response.status()).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: 'STALE_BASE_REVISION' } });
  const current = await f.read(original.cognitionId);
  expect(current).toMatchObject({ revisionNo: 2, normativeText: original.normativeText, temporalValidity: validity });
  expectSqlTime(f.core, current, validity);
  await page.reload();
  const retried = await correctText(page, original.cognitionId, 'I check all release histories before each dependency choice.');
  expect(retried.command).toMatchObject({ expectedRevisionId: current.revisionId, temporalValidity: validity });
  expect((await f.read(original.cognitionId)).revisionNo).toBe(3);
});

test('a new Workshop standard retains its STANDING default through the real command owner', async ({ page }) => {
  const f = await fixture(page);
  await f.open();
  const editor = page.getByRole('region', { name: 'Judgment standard', exact: true });
  for (const [name, value] of Object.entries({
    'Your exact normative wording': 'Choose reversible changes when evidence is incomplete.',
    'Decision domain': 'architecture changes',
    Situation: 'Evidence is incomplete and rollback matters.',
    'Required cues (one per line)': 'uncertain evidence',
    'What to do': 'Verify a rollback path before committing.',
    'Evidence requirement': 'An independent source must challenge the proposed change.',
    'Scope summary': 'Architecture changes with incomplete evidence.',
    'Activities (one per line)': 'implementation',
    'Objects (one per line)': 'architecture',
  }))
    await editor.getByRole('textbox', { name, exact: true }).fill(value);
  await editor.getByRole('checkbox', { name: 'The exact wording covers the material applicability above', exact: true }).check();
  const created = page.waitForResponse((result) => result.url().endsWith('/api/v1/cognition/judgment-standards') && result.request().method() === 'POST');
  await editor.getByRole('button', { name: 'Save judgment standard', exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toMatchObject({ temporalValidity: { kind: 'STANDING' } });
  const standard = ((await response.json()) as JudgmentStandardCommandResponse).standard;
  expect((await f.read(standard.cognitionId)).temporalValidity).toEqual({ kind: 'STANDING' });
  expectSqlTime(f.core, standard, { kind: 'STANDING' });
});
