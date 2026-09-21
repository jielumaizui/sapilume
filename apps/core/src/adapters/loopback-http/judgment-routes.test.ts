import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { type RunningCore, startCore } from '../../composition/root.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort, loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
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
  if (failures.length > 0) throw new AggregateError(failures, 'judgment HTTP fixture cleanup failed');
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-judgment-http-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const core = await startCore({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(core);
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('missing browser ticket');
  const bootstrap = await http({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  const session = JSON.parse(bootstrap.body) as { sessionToken: string; csrfToken: string };
  const readHeaders = {
    host: canonical.host,
    origin: canonical.origin,
    'x-sapilume-web-session': session.sessionToken,
  };
  return {
    core,
    readHeaders,
    commandHeaders: {
      ...readHeaders,
      'content-type': 'application/json',
      'x-sapilume-csrf': session.csrfToken,
    },
  };
}

const payload = {
  trigger: {
    decisionDomain: 'dependency choices',
    situationSummary: 'Choose a production dependency',
    requiredCues: ['maintenance history', 'exit cost'],
    excludedCues: ['popularity alone'],
  },
  judgmentMoves: [{ kind: 'CHECK', prompt: 'Check maintenance history', materiality: 'REQUIRED' }],
  evidenceRequirements: [
    {
      role: 'SUPPORT',
      description: 'Use primary maintenance records',
      acceptableSourceKindIds: ['FILE', 'USER_COMMAND'],
      minIndependentGroups: 1,
      requiresObjectiveObservation: false,
    },
  ],
  applicability: {
    summary: 'Production dependency choices',
    activities: ['software design'],
    objects: ['dependencies'],
    toolsTechnologies: [],
    environments: ['production'],
    audiences: [],
  },
  recommendedObservation: 'Review the latest two release cycles',
} as const;

async function post(core: RunningCore, headers: Record<string, string>, path: string, body: unknown) {
  const response = await http({ port: core.port, path, method: 'POST', headers, body: JSON.stringify(body) });
  return { status: response.status, body: JSON.parse(response.body) as Record<string, unknown> };
}

describe('judgment standard routes', () => {
  it('keeps session, CSRF, settings, direct creation, Hive inspection and correction on one public chain', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const anonymous = await http({
      port: core.port,
      path: '/api/v1/p5/settings',
      headers: { host: readHeaders.host },
    });
    expect(anonymous.status).toBe(401);

    const initialSettings = await http({ port: core.port, path: '/api/v1/p5/settings', headers: readHeaders });
    expect(JSON.parse(initialSettings.body)).toEqual({
      p5Enabled: false,
      p5Revision: 0,
      judgmentStandardFormationEnabled: false,
      judgmentStandardFormationRevision: 0,
      decisionSupportEnabled: false,
      decisionSupportRevision: 0,
      restoreEpoch: 0,
    });
    const noCsrf = await post(core, { ...readHeaders, 'content-type': 'application/json' }, '/api/v1/p5/settings', {
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
      decisionSupportEnabled: true,
      expectedDecisionSupportRevision: 0,
    });
    expect(noCsrf.status).toBe(403);

    const configured = await post(core, commandHeaders, '/api/v1/p5/settings', {
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
      decisionSupportEnabled: true,
      expectedDecisionSupportRevision: 0,
    });
    expect(configured).toMatchObject({
      status: 200,
      body: { p5Enabled: true, p5Revision: 1, judgmentStandardFormationRevision: 1, decisionSupportEnabled: true, decisionSupportRevision: 1 },
    });

    const invalid = await post(core, commandHeaders, '/api/v1/cognition/judgment-standards', { commandId: 'invalid' });
    expect(invalid).toMatchObject({ status: 400, body: { error: { code: 'JUDGMENT_STANDARD_COMMAND_INVALID' } } });

    const createBody = {
      commandId: 'http-create-1',
      normativeText: 'I will always check maintenance history and exit cost when choosing a production dependency.',
      payload,
      temporalValidity: { kind: 'STANDING' },
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    };
    const created = await post(core, commandHeaders, '/api/v1/cognition/judgment-standards', createBody);
    expect(created).toMatchObject({
      status: 200,
      body: {
        created: true,
        standard: {
          revisionNo: 1,
          normativeText: createBody.normativeText,
          projection: { eligibility: 'ELIGIBLE', baseMaturity: 'ESTABLISHED', reason: 'DIRECT_USER_NORM' },
        },
      },
    });
    const standard = created.body.standard as { cognitionId: string; revisionId: string };
    const createOperationId = core.stack.db.get<{ created_by_operation_id: string }>(
      'SELECT created_by_operation_id FROM cg_revisions WHERE cognitive_revision_id = ?',
      standard.revisionId,
    )!.created_by_operation_id;

    const genericCorrection = await post(core, commandHeaders, '/api/v1/cognition-commands', {
      operation: 'CORRECT',
      commandText: 'Bypass the structured payload owner.',
      evidenceRefs: null,
      exactQuote: null,
      cognitionId: standard.cognitionId,
      expectedRevisionId: standard.revisionId,
      useForEvolution: false,
      idempotencyKey: 'generic-correction-must-fail',
    });
    expect(genericCorrection).toMatchObject({ status: 400, body: { error: { code: 'COGNITION_COMMAND_INVALID' } } });
    expect(core.stack.db.get('SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = ?', standard.cognitionId)).toEqual({
      current_revision_id: standard.revisionId,
    });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_revisions WHERE cognition_id = ?', standard.cognitionId)).toEqual({ count: 1 });

    const read = await http({
      port: core.port,
      path: `/api/v1/cognition/judgment-standards/${standard.cognitionId}`,
      headers: readHeaders,
    });
    expect(JSON.parse(read.body)).toMatchObject({ cognitionId: standard.cognitionId, revisionId: standard.revisionId });

    const hive = await http({
      port: core.port,
      path: `/api/v1/cognitions/${standard.cognitionId}`,
      headers: readHeaders,
    });
    expect(JSON.parse(hive.body)).toMatchObject({
      cognitionId: standard.cognitionId,
      type: 'UserDecision',
      judgmentStandard: { revisionId: standard.revisionId, payload: { trigger: { decisionDomain: 'dependency choices' } } },
    });

    const corrected = await post(core, commandHeaders, `/api/v1/cognition/judgment-standards/${standard.cognitionId}/corrections`, {
      ...createBody,
      commandId: 'http-correct-1',
      expectedRevisionId: standard.revisionId,
      relation: 'NARROWS',
      normativeText: 'For production services, I will check maintenance history before choosing a dependency.',
      payload: { ...payload, applicability: { ...payload.applicability, summary: 'Production service dependency choices' } },
    });
    expect(corrected).toMatchObject({ status: 200, body: { created: true, standard: { cognitionId: standard.cognitionId, revisionNo: 2 } } });

    const historicalWorkshop = await http({
      port: core.port,
      path: `/api/v1/cognition-operations/${createOperationId}`,
      headers: readHeaders,
    });
    expect(JSON.parse(historicalWorkshop.body)).toMatchObject({
      judgmentStandard: {
        revisionId: standard.revisionId,
        revisionNo: 1,
        normativeText: createBody.normativeText,
        projection: { eligibility: 'INELIGIBLE', reason: 'NOT_CURRENT_REVISION' },
      },
    });

    const stale = await post(core, commandHeaders, `/api/v1/cognition/judgment-standards/${standard.cognitionId}/corrections`, {
      ...createBody,
      commandId: 'http-correct-stale',
      expectedRevisionId: standard.revisionId,
      relation: 'SUPERSEDES',
    });
    expect(stale).toMatchObject({ status: 409, body: { error: { code: 'STALE_BASE_REVISION' } } });
  });
});
