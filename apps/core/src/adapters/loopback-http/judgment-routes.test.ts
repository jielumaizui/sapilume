import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpsRequest, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublicWebTransport } from '../external-search/public-web-transport.js';
import type { ModelTransport } from '../cognition-model/openai-compatible-adapter.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { RunningCore } from '../../composition/root.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { judgmentHttpPayload as payload, startJudgmentHttpFixture } from '../../test-support/judgment-http-fixture.js';
import { requestContextAfterExternalEvidence } from '../../test-support/judgment-context-fixture.js';
import { loopbackHttpsCertificate } from '../../test-support/loopback-https.js';
import { ExternalSearchAdmissionPreview } from '../../application/external-search-admission-preview.js';
import { SqliteSourceExternalSearchRepository } from '../sqlite/source-external-search-repository.js';
import { scanSupportBundle } from '../../composition/support-redaction.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
const safetyServers: Server[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of cores.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const server of safetyServers.splice(0).reverse()) {
    try {
      await new Promise<void>((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error))));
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

const fixture = (publicWebTransport?: PublicWebTransport, modelTransport?: ModelTransport) =>
  startJudgmentHttpFixture(roots, cores, publicWebTransport, modelTransport);

async function post(core: RunningCore, headers: Record<string, string>, path: string, body: unknown) {
  const response = await http({ port: core.port, path, method: 'POST', headers, body: JSON.stringify(body) });
  return { status: response.status, body: JSON.parse(response.body) as Record<string, unknown> };
}

describe('judgment standard routes', () => {
  it('captures one exact USER approval for a bounded decision-support envelope and revokes without changing switches', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const initial = await http({ port: core.port, path: '/api/v1/p5/decision-support/envelope', headers: readHeaders });
    expect(JSON.parse(initial.body)).toBeNull();
    expect(
      await post(core, commandHeaders, '/api/v1/p5/settings', {
        p5Enabled: true,
        judgmentStandardFormationEnabled: false,
        expectedP5Revision: 0,
        expectedJudgmentStandardFormationRevision: 0,
        decisionSupportEnabled: true,
        expectedDecisionSupportRevision: 0,
      }),
    ).toMatchObject({ status: 200, body: { p5Revision: 1, decisionSupportRevision: 1 } });
    const scope = {
      maxCadence: 'NORMAL',
      maxExpressionDepth: 'COMPACT',
      allowAutoActivationWithinEnvelope: true,
      interventionBudgetRevisionRef: 1,
    };
    const preview = await post(core, commandHeaders, '/api/v1/p5/decision-support/envelope/approval-text', { scope, locale: 'en' });
    expect(preview).toMatchObject({ status: 200, body: { approvalText: expect.stringMatching(/^I authorize Sapilume.*NORMAL/u) } });
    const command = {
      commandId: randomUUID(),
      approvalText: preview.body.approvalText,
      scope,
      expectedGeneration: 0,
      expectedP5Revision: 1,
      expectedDecisionSupportRevision: 1,
    };
    expect(await post(core, { ...readHeaders, 'content-type': 'application/json' }, '/api/v1/p5/decision-support/envelope', command)).toMatchObject({
      status: 403,
    });
    expect(await post(core, commandHeaders, '/api/v1/p5/decision-support/envelope', { ...command, approvalText: 'I approve anything' })).toMatchObject({
      status: 409,
      body: { error: { code: 'DECISION_SUPPORT_ENVELOPE_CONFLICT' } },
    });
    const approved = await post(core, commandHeaders, '/api/v1/p5/decision-support/envelope', command);
    expect(approved).toMatchObject({ status: 200, body: { generation: 1, maxCadence: 'NORMAL', allowAutoActivationWithinEnvelope: true } });
    expect(await post(core, commandHeaders, '/api/v1/p5/decision-support/envelope', command)).toEqual(approved);
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM uc_decision_support_envelopes')).toEqual({ count: 1 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE command_id = ?', command.commandId)).toEqual({ count: 1 });
    const revoked = await post(core, commandHeaders, '/api/v1/p5/decision-support/envelope/revoke', { expectedGeneration: 1 });
    expect(revoked).toMatchObject({ status: 200, body: { generation: 1, revokedAtMs: expect.any(Number) } });
    expect(await post(core, commandHeaders, '/api/v1/p5/decision-support/envelope/revoke', { expectedGeneration: 1 })).toMatchObject({ status: 409 });
    expect(JSON.parse((await http({ port: core.port, path: '/api/v1/p5/settings', headers: readHeaders })).body)).toMatchObject({
      p5Enabled: true,
      decisionSupportEnabled: true,
    });
  });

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
      proactiveReviewEnabled: false,
      proactiveReviewRevision: 0,
      automaticSearchEnabled: false,
      automaticSearchRevision: 0,
      disabledReviewKinds: [],
      disabledReviewKindsRevision: 0,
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

describe('external search profile routes', () => {
  it('stores only credential references, preserves CAS, and does not send a request', async () => {
    const { core, platform, readHeaders, commandHeaders } = await fixture();
    const initial = await http({ port: core.port, path: '/api/v1/p5/external-search/profile', headers: readHeaders });
    expect(initial.status).toBe(200);
    expect(JSON.parse(initial.body)).toBeNull();
    const key = 'tvly-synthetic-isolated-credential-0001';
    const body = {
      expectedGeneration: 0,
      enabled: false,
      fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      resultHostAllowlist: [],
      credentialSlots: [{ ordinal: 1, quotaPoolRef: 'default', credential: { action: 'set', secret: key } }],
    };
    const noCsrf = await post(core, { ...readHeaders, 'content-type': 'application/json' }, '/api/v1/p5/external-search/profile', body);
    expect(noCsrf.status).toBe(403);
    const splitPool = await post(core, commandHeaders, '/api/v1/p5/external-search/profile', {
      ...body,
      credentialSlots: [
        body.credentialSlots[0],
        { ordinal: 2, quotaPoolRef: 'user@example.com', credential: { action: 'set', secret: 'tvly-synthetic-isolated-credential-0002' } },
      ],
    });
    expect(splitPool.status).toBe(400);
    expect(core.stack.db.get("SELECT 1 FROM app_configuration_values WHERE key = 'p5.external_search_profile'")).toBeUndefined();
    const saved = await post(core, commandHeaders, '/api/v1/p5/external-search/profile', body);
    expect(saved).toMatchObject({ status: 200, body: { generation: 1, enabled: false, credentialSlots: [{ ordinal: 1, quotaPoolRef: 'default' }] } });
    expect(JSON.stringify(saved.body)).not.toContain(key);
    const account = (saved.body['credentialSlots'] as Array<{ credentialRef: string }>)[0]!.credentialRef;
    expect(await platform.credentials.read('sapilume.tavily-search-v1', account)).toBe(key);
    const persisted = core.stack.db.get<{ value_json: string }>("SELECT value_json FROM app_configuration_values WHERE key = 'p5.external_search_profile'");
    expect(persisted?.value_json).not.toContain(key);
    const stale = await post(core, commandHeaders, '/api/v1/p5/external-search/profile', body);
    expect(stale).toMatchObject({ status: 409, body: { error: { code: 'EXTERNAL_SEARCH_PROFILE_STALE' } } });
    expect(core.stack.db.get<{ revision: number }>("SELECT revision FROM app_configuration_values WHERE key = 'p5.external_search_profile'")).toEqual({
      revision: 1,
    });
    await platform.credentials.delete('sapilume.tavily-search-v1', account);
    const missing = await http({ port: core.port, path: '/api/v1/p5/external-search/profile', headers: readHeaders });
    expect(JSON.parse(missing.body)).toMatchObject({ credentialSlots: [{ status: 'NEEDS_REBIND' }] });
    core.stack.db.run('UPDATE sl_schema_metadata SET restore_epoch = 1 WHERE metadata_id = 1');
    const restored = await http({ port: core.port, path: '/api/v1/p5/external-search/profile', headers: readHeaders });
    expect(JSON.parse(restored.body)).toMatchObject({ enabled: false, credentialSlots: [{ status: 'NEEDS_REBIND' }] });
    const keepAfterRestore = await post(core, commandHeaders, '/api/v1/p5/external-search/profile', {
      expectedGeneration: 1,
      enabled: true,
      fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      resultHostAllowlist: [],
      credentialSlots: [{ ordinal: 1, quotaPoolRef: 'default', credential: { action: 'keep' } }],
    });
    expect(keepAfterRestore).toMatchObject({ status: 409, body: { error: { code: 'EXTERNAL_SEARCH_CREDENTIAL_REBIND_REQUIRED' } } });
  });
  it('keeps three ordered credential slots in declared pools without copying their secrets', async () => {
    const { core, platform, commandHeaders } = await fixture();
    const secrets = [1, 2, 3].map((ordinal) => `tvly-synthetic-slot-${ordinal}-isolated-secret`);
    const saved = await post(core, commandHeaders, '/api/v1/p5/external-search/profile', {
      expectedGeneration: 0,
      enabled: true,
      fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      resultHostAllowlist: [],
      credentialSlots: secrets.map((secret, index) => ({
        ordinal: index + 1,
        quotaPoolRef: index === 2 ? 'pool-3' : 'default',
        credential: { action: 'set', secret },
      })),
    });
    expect(saved.status).toBe(200);
    const slots = saved.body.credentialSlots as Array<{ ordinal: number; credentialRef: string; quotaPoolRef: string; status: string }>;
    expect(slots.map(({ quotaPoolRef }) => quotaPoolRef)).toEqual(['default', 'default', 'pool-3']);
    const stored = core.stack.db.get<{ value_json: string }>("SELECT value_json FROM app_configuration_values WHERE key = 'p5.external_search_profile'");
    for (const [index, slot] of slots.entries()) {
      expect(await platform.credentials.read('sapilume.tavily-search-v1', slot.credentialRef)).toBe(secrets[index]);
      expect(JSON.stringify(saved.body)).not.toContain(secrets[index]);
      expect(stored?.value_json).not.toContain(secrets[index]);
    }
  });
});

describe('external evidence request routes', () => {
  it('captures an exact USER request, one gap, checkpoint and protected query without external execution', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const configured = await post(core, commandHeaders, '/api/v1/p5/settings', {
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    expect(configured.status).toBe(200);
    const created = await post(core, commandHeaders, '/api/v1/cognition/judgment-standards', {
      commandId: 'external-request-standard',
      normativeText: 'I check maintenance evidence before choosing a production dependency.',
      payload: {
        ...payload,
        evidenceRequirements: payload.evidenceRequirements.map((requirement) => ({ ...requirement, requiresObjectiveObservation: true })),
      },
      temporalValidity: { kind: 'STANDING' },
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    });
    expect(created.status).toBe(200);
    const standard = created.body.standard as { cognitionId: string; revisionId: string };
    const progressPath = `/api/v1/cognition/judgment-standards/${standard.cognitionId}/external-evidence-progress`;
    expect((await http({ port: core.port, path: progressPath, headers: { host: readHeaders.host } })).status).toBe(401);
    const initialProgress = await http({ port: core.port, path: progressPath, headers: readHeaders });
    expect(initialProgress.status).toBe(200);
    expect(JSON.parse(initialProgress.body)).toEqual({
      distinctSituationCount: 0,
      handoffOnlyCount: 0,
      renderedCount: 0,
      nextCheckpointOrdinal: 2,
      checkpoints: [],
    });
    const generations = core.stack.dataLifecycle.ownerGenerations();
    const automaticConfirmationPath = '/api/v1/p5/external-search/automatic-query-confirmations';
    const automaticConfirmation = {
      commandId: randomUUID(),
      cognitionId: standard.cognitionId,
      expectedRevisionId: standard.revisionId,
      checkpointId: randomUUID(),
      gapId: randomUUID(),
      gapGeneration: 1,
      publicQuestion: 'What public maintenance evidence compares dependency Alpha and Beta?',
      publicQuestionPubliclyApproved: true,
      expectedP5Revision: 1,
      expectedDataPermissionGeneration: generations.permissionGeneration,
      expectedDeletionGeneration: generations.deletionGeneration,
      expectedRestoreEpoch: 0,
    };
    expect((await post(core, { ...readHeaders, 'content-type': 'application/json' }, automaticConfirmationPath, automaticConfirmation)).status).toBe(403);
    expect((await post(core, commandHeaders, automaticConfirmationPath, automaticConfirmation)).status).toBe(409);
    expect(
      (
        await post(core, commandHeaders, automaticConfirmationPath, {
          ...automaticConfirmation,
          publicQuestion: 'read /Users/private/maintenance records',
        })
      ).status,
    ).toBe(400);
    const request = {
      commandId: randomUUID(),
      cognitionId: standard.cognitionId,
      expectedRevisionId: standard.revisionId,
      requirementOrdinal: 0,
      requestText: 'Please search external evidence for the current maintenance requirement.',
      publicQuestion: 'dependency choices primary maintenance records',
      publicQuestionPubliclyApproved: true,
      expectedP5Revision: 1,
      expectedDataPermissionGeneration: generations.permissionGeneration,
      expectedDeletionGeneration: generations.deletionGeneration,
      expectedRestoreEpoch: 0,
    };
    const deniedCsrf = await post(core, { ...readHeaders, 'content-type': 'application/json' }, '/api/v1/p5/external-search/requests', request);
    expect(deniedCsrf.status).toBe(403);
    const unsafe = await post(core, commandHeaders, '/api/v1/p5/external-search/requests', {
      ...request,
      publicQuestion: 'dependency choices /Users/private/maintenance records',
    });
    expect(unsafe).toMatchObject({ status: 400, body: { error: { code: 'QUERY_REDACTION_REQUIRED' } } });
    const negated = await post(core, commandHeaders, '/api/v1/p5/external-search/requests', {
      ...request,
      requestText: 'Please do not search external evidence for this requirement.',
    });
    expect(negated).toMatchObject({ status: 400, body: { error: { code: 'EXTERNAL_EVIDENCE_EXPLICIT_REQUEST_REQUIRED' } } });
    expect(core.stack.db.get("SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'EXTERNAL_SEARCH_REQUEST_V1'")).toEqual({ count: 0 });
    const accepted = await post(core, commandHeaders, '/api/v1/p5/external-search/requests', request);
    expect(accepted).toMatchObject({
      status: 200,
      body: {
        gap: { target: { kind: 'USER_REQUEST', judgmentRevisionId: standard.revisionId }, autoSearchDepth: 0, state: 'OPEN' },
        plan: { planGeneration: 1, rounds: [{ publicQuestion: request.publicQuestion, maxResults: 5 }], maxProviderSendIntents: 2, maxFetches: 5 },
        progress: { distinctSituationCount: 0, handoffOnlyCount: 0, renderedCount: 0, nextCheckpointOrdinal: 2, checkpoints: [] },
        admission: {
          status: 'DENIED',
          denialReasons: expect.arrayContaining([
            'REQUIREMENT_NOT_PUBLIC_SEARCHABLE',
            'PROFILE_MISSING',
            'PROVIDER_ALLOWANCE_UNVERIFIED',
            'PRODUCT_BUDGET_UNAVAILABLE',
          ]),
          quote: {
            worstCaseBasicRequests: 2,
            worstCaseCredits: 2,
            maxFetches: 5,
            maxFetchBytes: null,
            monthlyUntouchableReserve: 200,
            providerCreditsRemaining: null,
            nextTrustedResetAtMs: null,
          },
        },
      },
    });
    const planPath = `/api/v1/cognition/judgment-standards/${standard.cognitionId}/external-evidence-plan?requirementOrdinal=0`;
    expect((await http({ port: core.port, path: planPath, headers: { host: readHeaders.host } })).status).toBe(401);
    const currentPlan = await http({ port: core.port, path: planPath, headers: readHeaders });
    expect(currentPlan.status).toBe(200);
    expect(currentPlan.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(currentPlan.body)).toMatchObject({
      gap: accepted.body.gap,
      plan: accepted.body.plan,
      progress: { distinctSituationCount: 0 },
      admission: { status: 'DENIED' },
    });
    const current = core.stack.externalEvidenceRequest.readCurrent(standard.cognitionId, 0);
    if (current === null) throw new Error('canonical external evidence plan missing');
    const admission = new ExternalSearchAdmissionPreview(
      core.stack.p5Settings,
      core.stack.externalSearchProfile,
      core.stack.externalSearchAuthorization,
      core.stack.dataLifecycle,
      new SqliteSourceExternalSearchRepository(core.stack.db),
      () => core.stack.userControl.getState().userId,
      () => null,
    );
    expect(admission.forPlan({ ...current.gap, autoSearchDepth: 1 }, current.plan, Date.now()).denialReasons).toContain('CAUSAL_DEPTH_LIMIT');
    const replay = await post(core, commandHeaders, '/api/v1/p5/external-search/requests', request);
    expect(replay.body.gap).toEqual(accepted.body.gap);
    expect(replay.body.plan).toEqual(accepted.body.plan);
    expect((await post(core, commandHeaders, '/api/v1/p5/external-search/requests', { ...request, publicQuestion: 'different public question' })).status).toBe(
      409,
    );
    expect(core.stack.db.get("SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'EXTERNAL_SEARCH_REQUEST_V1'")).toEqual({ count: 1 });
    expect(core.stack.db.get("SELECT COUNT(*) AS count FROM cg_evidence_gaps WHERE target_kind = 'USER_REQUEST'")).toEqual({ count: 1 });
    expect(
      core.stack.db.get<{ requirement_json: string }>("SELECT requirement_json FROM cg_evidence_gaps WHERE target_kind = 'USER_REQUEST'")?.requirement_json,
    ).not.toContain(request.publicQuestion);
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_evidence_checkpoints')).toEqual({ count: 1 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_external_evidence_query_plans')).toEqual({ count: 1 });
    expect(core.stack.db.get("SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind IN ('EXTERNAL_SEARCH_QUERY', 'EXTERNAL_PUBLIC_FETCH')")).toEqual({
      count: 0,
    });
    const requestSource = core.stack.db.get<{ source_id: string }>('SELECT source_id FROM se_user_command_receipts WHERE command_id = ?', request.commandId);
    const deletionTarget = requestSource === undefined ? null : core.stack.sourceEvidence.findSourceDeletionTarget(requestSource.source_id);
    if (requestSource === undefined || deletionTarget === null) throw new Error('exact search request Source missing');
    const preview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId: core.stack.userControl.getState().userId,
      sourceId: requestSource.source_id,
      expectedSourceGeneration: deletionTarget.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({
      previewId: preview.previewId,
      userId: core.stack.userControl.getState().userId,
      sourceId: requestSource.source_id,
    });
    expect(core.stack.db.get("SELECT state FROM cg_evidence_gaps WHERE target_kind = 'USER_REQUEST'")).toEqual({ state: 'INVALIDATED' });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_external_evidence_query_plans')).toEqual({ count: 0 });
    const deletedPlan = await http({ port: core.port, path: planPath, headers: readHeaders });
    expect(deletedPlan.status).toBe(200);
    expect(JSON.parse(deletedPlan.body)).toBeNull();
    const deletedReplay = await post(core, commandHeaders, '/api/v1/p5/external-search/requests', request);
    expect(deletedReplay.status).toBe(409);
    expect(JSON.stringify(deletedReplay.body)).not.toContain(request.publicQuestion);
  });
});

describe('external search authorization routes', () => {
  it('captures exact USER approval and two scoped grants atomically, and revokes both', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const unauthorized = await http({ port: core.port, path: '/api/v1/p5/external-search/authorization', headers: { host: readHeaders.host } });
    expect(unauthorized.status).toBe(401);
    const initial = await http({ port: core.port, path: '/api/v1/p5/external-search/authorization', headers: readHeaders });
    expect(JSON.parse(initial.body)).toBeNull();
    const settings = await post(core, commandHeaders, '/api/v1/p5/settings', {
      p5Enabled: true,
      judgmentStandardFormationEnabled: false,
      automaticSearchEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
      expectedAutomaticSearchRevision: 0,
    });
    expect(settings.status).toBe(200);
    const profile = await post(core, commandHeaders, '/api/v1/p5/external-search/profile', {
      expectedGeneration: 0,
      enabled: true,
      fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      resultHostAllowlist: [],
      credentialSlots: [{ ordinal: 1, quotaPoolRef: 'default', credential: { action: 'set', secret: 'tvly-synthetic-isolated-credential-0001' } }],
    });
    expect(profile.status).toBe(200);
    const setup = await http({ port: core.port, path: '/api/v1/p5/external-search/authorization/preconditions', headers: readHeaders });
    expect(JSON.parse(setup.body)).toMatchObject({ profileGeneration: 1, profileReady: true, p5Revision: 1, automaticSearchRevision: 1 });
    const scope = {
      allowedGapTargetKinds: ['USER_REQUEST'],
      queryPayloadClass: 'PUBLIC_ABSTRACTED_GAP_V1',
      allowRawUserTerms: false,
      providerApiDestinationFingerprint: profile.body['destinationFingerprint'],
      resultFetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      hostAllowlist: [],
      allowedMediaTypes: ['text/html'],
      maxRepresentationBytes: 100_000,
      retentionPolicy: { kind: 'METADATA_ONLY' },
      validUntilMs: null,
    };
    const generations = core.stack.dataLifecycle.ownerGenerations();
    const switchedOff = await post(core, commandHeaders, '/api/v1/p5/settings', {
      p5Enabled: true,
      judgmentStandardFormationEnabled: false,
      automaticSearchEnabled: false,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 0,
      expectedAutomaticSearchRevision: 1,
    });
    expect(switchedOff.status).toBe(200);
    const disabledCommand = {
      commandId: 'external-approval-1',
      approvalText: '  Allow public evidence queries for my explicit requests.  ',
      scope,
      expectedAuthorizationGeneration: 0,
      expectedP5Revision: 1,
      expectedAutomaticSearchRevision: 2,
      expectedProfileGeneration: 1,
      expectedDataPermissionGeneration: generations.permissionGeneration,
      expectedDeletionGeneration: generations.deletionGeneration,
      expectedRestoreEpoch: 0,
    };
    expect(await post(core, commandHeaders, '/api/v1/p5/external-search/authorization', disabledCommand)).toMatchObject({
      status: 409,
      body: { error: { code: 'EXTERNAL_SEARCH_AUTHORIZATION_STALE' } },
    });
    expect(
      core.stack.db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind IN ('EXTERNAL_SEARCH_QUERY', 'EXTERNAL_PUBLIC_FETCH', 'USER_COMMAND_CAPTURE')",
      ),
    ).toEqual({ count: 0 });
    const switchedOn = await post(core, commandHeaders, '/api/v1/p5/settings', {
      p5Enabled: true,
      judgmentStandardFormationEnabled: false,
      automaticSearchEnabled: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 0,
      expectedAutomaticSearchRevision: 2,
    });
    expect(switchedOn.status).toBe(200);
    const command = { ...disabledCommand, expectedAutomaticSearchRevision: 3 };
    const denied = await post(core, { ...readHeaders, 'content-type': 'application/json' }, '/api/v1/p5/external-search/authorization', command);
    expect(denied.status).toBe(403);
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM dl_external_search_authorizations')).toEqual({ count: 0 });
    const stale = await post(core, commandHeaders, '/api/v1/p5/external-search/authorization', { ...command, expectedProfileGeneration: 2 });
    expect(stale.status).toBe(409);
    expect(
      core.stack.db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind IN ('EXTERNAL_SEARCH_QUERY', 'EXTERNAL_PUBLIC_FETCH')",
      ),
    ).toEqual({ count: 0 });
    core.stack.db.exec(
      `CREATE TEMP TRIGGER reject_external_authorization BEFORE INSERT ON dl_external_search_authorizations
       BEGIN SELECT RAISE(ABORT, 'synthetic envelope failure'); END`,
    );
    const failed = await post(core, commandHeaders, '/api/v1/p5/external-search/authorization', command);
    expect(failed.status).toBe(500);
    expect(
      core.stack.db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind IN ('EXTERNAL_SEARCH_QUERY', 'EXTERNAL_PUBLIC_FETCH', 'USER_COMMAND_CAPTURE')",
      ),
    ).toEqual({ count: 0 });
    expect(
      core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'EXTERNAL_SEARCH_APPROVAL_V1'"),
    ).toEqual({ count: 0 });
    core.stack.db.exec('DROP TRIGGER reject_external_authorization');
    const approved = await post(core, commandHeaders, '/api/v1/p5/external-search/authorization', command);
    expect(approved).toMatchObject({ status: 200, body: { state: 'ACTIVE', generation: 1, approvalCommandId: command.commandId } });
    const saved = approved.body as { searchPermissionId: string; fetchPermissionId: string; approvalEvidenceSpanId: string };
    expect(saved.searchPermissionId).not.toBe(saved.fetchPermissionId);
    expect(core.stack.dataLifecycle.dataUseGrant(saved.searchPermissionId)?.scope).toMatchObject({
      operation: { mode: 'EXACT', value: 'EXTERNAL_EVIDENCE_SEARCH' },
      binding: { mode: 'EXACT', value: 'PUBLIC_ABSTRACTED_GAP_V1' },
    });
    expect(
      core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [saved.approvalEvidenceSpanId] }).spans[0],
    ).toMatchObject({ role: 'USER', quote: command.approvalText });
    const originalEnvelope = core.stack.db.get<{ envelope_json: string }>('SELECT envelope_json FROM dl_external_search_authorizations')?.envelope_json;
    if (originalEnvelope === undefined) throw new Error('missing saved external authorization');
    core.stack.db.run('UPDATE dl_external_search_authorizations SET envelope_json = ?', JSON.stringify({ ...scope, maxRepresentationBytes: 99_999 }));
    expect(() => core.stack.externalSearchAuthorization.read()).toThrow('EXTERNAL_SEARCH_AUTHORIZATION_CORRUPT');
    core.stack.db.run('UPDATE dl_external_search_authorizations SET envelope_json = ?', originalEnvelope);
    expect(await post(core, commandHeaders, '/api/v1/p5/external-search/authorization', command)).toMatchObject({ status: 200, body: { generation: 1 } });
    expect(await post(core, commandHeaders, '/api/v1/p5/external-search/authorization', { ...command, expectedRestoreEpoch: 1 })).toMatchObject({
      status: 409,
      body: { error: { code: 'EXTERNAL_SEARCH_AUTHORIZATION_CONFLICT' } },
    });
    const revoked = await post(core, commandHeaders, '/api/v1/p5/external-search/authorization/revoke', { expectedGeneration: 1 });
    expect(revoked).toMatchObject({ status: 200, body: { state: 'REVOKED', generation: 2 } });
    expect(core.stack.dataLifecycle.dataUseGrant(saved.searchPermissionId)?.state).toBe('revoked');
    expect(core.stack.dataLifecycle.dataUseGrant(saved.fetchPermissionId)?.state).toBe('revoked');
    const next = core.stack.externalSearchAuthorization.preconditions();
    const replacement = await post(core, commandHeaders, '/api/v1/p5/external-search/authorization', {
      ...command,
      commandId: 'external-approval-2',
      expectedAuthorizationGeneration: next.authorizationGeneration,
      expectedDataPermissionGeneration: next.dataPermissionGeneration,
    });
    expect(replacement).toMatchObject({ status: 200, body: { state: 'ACTIVE', generation: 3 } });
    const active = replacement.body as { approvalCommandId: string; searchPermissionId: string; fetchPermissionId: string };
    const approvalSource = core.stack.db.get<{ source_id: string }>(
      'SELECT source_id FROM se_user_command_receipts WHERE command_id = ?',
      active.approvalCommandId,
    );
    const approvalTarget = approvalSource === undefined ? null : core.stack.sourceEvidence.findSourceDeletionTarget(approvalSource.source_id);
    if (approvalSource === undefined || approvalTarget === null) throw new Error('active approval Source missing');
    const approvalPreview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId: core.stack.userControl.getState().userId,
      sourceId: approvalSource.source_id,
      expectedSourceGeneration: approvalTarget.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({
      previewId: approvalPreview.previewId,
      userId: core.stack.userControl.getState().userId,
      sourceId: approvalSource.source_id,
    });
    expect(core.stack.externalSearchAuthorization.read()).toMatchObject({ state: 'REVOKED', generation: 4 });
    expect(core.stack.dataLifecycle.dataUseGrant(active.searchPermissionId)?.state).toBe('revoked');
    expect(core.stack.dataLifecycle.dataUseGrant(active.fetchPermissionId)?.state).toBe('revoked');
  });
});

async function localEvidenceSafetyServer() {
  const certificate = loopbackHttpsCertificate();
  const received: Array<{ method: string; path: string; authorization: string | undefined; body: string }> = [];
  const searchResults = [{ title: 'Public maintenance report', url: 'https://evidence.example/report', content: 'Provider snippet only', score: 0.91 }];
  const server = createServer(certificate, (request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        method: request.method ?? '',
        path: request.url ?? '',
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (request.url === '/usage') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ key: { usage: 0, limit: 1_000 }, account: { current_plan: 'Researcher', plan_usage: 0, plan_limit: 1_000 } }));
      } else if (request.url === '/search') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            results: searchResults,
          }),
        );
      } else if (request.url === '/report') {
        response.writeHead(200, { 'content-type': 'text/plain', link: '<https://creativecommons.org/publicdomain/zero/1.0/>; rel="license"' });
        response.end('Readable public maintenance evidence.\n\nSecond exact paragraph.');
      } else {
        response.writeHead(404);
        response.end();
      }
    });
  });
  safetyServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const calls: Array<{ method: 'GET' | 'POST'; url: string }> = [];
  const transport: PublicWebTransport = {
    async request(input) {
      calls.push({ method: input.method, url: input.url });
      const path =
        input.method === 'GET' && input.url === 'https://api.tavily.com/usage'
          ? '/usage'
          : input.method === 'POST' && input.url === 'https://api.tavily.com/search'
            ? '/search'
            : input.method === 'GET' && input.url === 'https://evidence.example/robots.txt'
              ? '/robots.txt'
              : input.method === 'GET' && input.url === 'https://evidence.example/report'
                ? '/report'
                : null;
      if (path === null || input.policy.allowedPorts.join(',') !== '443') throw new Error('SAFETY_SERVER_DESTINATION_INVALID');
      return await new Promise<Awaited<ReturnType<PublicWebTransport['request']>>>((resolve, reject) => {
        const outgoing = httpsRequest(
          {
            hostname: 'localhost',
            family: 4,
            port,
            path,
            method: input.method,
            headers: input.headers,
            ca: certificate.cert,
            servername: 'localhost',
            signal: input.signal,
          },
          (incoming) => {
            const chunks: Buffer[] = [];
            let byteCount = 0;
            const peerAddress = incoming.socket.remoteAddress ?? '';
            incoming.on('data', (chunk: Buffer) => {
              byteCount += chunk.byteLength;
              if (byteCount > input.maximumResponseBytes) {
                outgoing.destroy(new Error('SAFETY_SERVER_RESPONSE_TOO_LARGE'));
                return;
              }
              chunks.push(Buffer.from(chunk));
            });
            incoming.once('end', () =>
              resolve({
                statusCode: incoming.statusCode ?? 0,
                headers: Object.fromEntries(Object.entries(incoming.headers).flatMap(([name, value]) => (typeof value === 'string' ? [[name, value]] : []))),
                body: Buffer.concat(chunks),
                url: input.url,
                peerAddress,
              }),
            );
            incoming.once('error', reject);
          },
        );
        outgoing.setTimeout(input.timeoutMs, () => outgoing.destroy(new Error('SAFETY_SERVER_TIMEOUT')));
        outgoing.once('error', reject);
        if (input.body !== null) outgoing.write(input.body);
        outgoing.end();
      });
    },
  };
  return { transport, calls, received };
}

describe('external evidence search execution routes', () => {
  it('runs approved search and exact-model relevance through independent WEB Source and gap settlement', async () => {
    const secret = 'tvly-synthetic-isolated-credential-0001';
    const { transport, calls, received } = await localEvidenceSafetyServer();
    const modelCalls: string[] = [];
    const modelSpanBodies: string[][] = [];
    let relevanceMode: 'COMPLETE' | 'PARTIAL' | 'UNRELATED' = 'COMPLETE';
    const modelTransport: ModelTransport = async (_url, init) => {
      const body = JSON.parse(init.body) as {
        model: string;
        response_format: { json_schema: { name: string } };
        messages: Array<{ role: string; content: string }>;
      };
      modelCalls.push(body.response_format.json_schema.name);
      if (body.response_format.json_schema.name !== 'sapilume_external_evidence_relevance') throw new Error('MODEL_PURPOSE_UNEXPECTED');
      const request = JSON.parse(body.messages[1]!.content) as { spans: Array<{ evidenceSpanId: string; bodyText: string }> };
      modelSpanBodies.push(request.spans.map((span) => span.bodyText));
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  candidates: request.spans.map((span) => ({
                    evidenceSpanId: span.evidenceSpanId,
                    relation: relevanceMode === 'UNRELATED' ? 'UNRELATED' : 'SUPPORTS',
                    coverage: relevanceMode === 'UNRELATED' ? 'NONE' : relevanceMode,
                  })),
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const { core, readHeaders, commandHeaders } = await fixture(transport, modelTransport);
    const modelProfile = await core.stack.modelProfiles.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.test/v1/chat/completions',
      modelId: 'synthetic-relevance-model',
      credential: { action: 'clear' },
      limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
    });
    core.stack.userControl.markCognitionModelProfileVerified({
      profileId: modelProfile.profileId,
      expectedGeneration: modelProfile.generation,
      smokedAtMs: Date.now(),
      capabilityFingerprint: `sha256:${'0'.repeat(64)}`,
    });
    await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: modelProfile.profileId, expectedGeneration: modelProfile.generation });
    expect(
      await post(core, commandHeaders, '/api/v1/p5/settings', {
        p5Enabled: true,
        judgmentStandardFormationEnabled: true,
        automaticSearchEnabled: true,
        expectedP5Revision: 0,
        expectedJudgmentStandardFormationRevision: 0,
        expectedAutomaticSearchRevision: 0,
      }),
    ).toMatchObject({ status: 200 });
    const created = await post(core, commandHeaders, '/api/v1/cognition/judgment-standards', {
      commandId: 'external-execution-standard',
      normativeText: 'I check maintenance evidence before choosing a production dependency.',
      payload: {
        ...payload,
        evidenceRequirements: payload.evidenceRequirements.map((requirement) => ({
          ...requirement,
          acceptableSourceKindIds: ['WEB'],
          requiresObjectiveObservation: false,
        })),
      },
      temporalValidity: { kind: 'STANDING' },
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    });
    expect(created.status).toBe(200);
    const standard = created.body.standard as { cognitionId: string; revisionId: string };
    const profile = await post(core, commandHeaders, '/api/v1/p5/external-search/profile', {
      expectedGeneration: 0,
      enabled: true,
      fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      resultHostAllowlist: [],
      credentialSlots: [{ ordinal: 1, quotaPoolRef: 'default', credential: { action: 'set', secret } }],
    });
    expect(profile.status).toBe(200);
    const allowance = await post(core, commandHeaders, '/api/v1/p5/external-search/profile/allowance/refresh', {
      expectedGeneration: profile.body.generation,
    });
    expect(allowance).toMatchObject({
      status: 200,
      body: { generation: 1, confirmedCreditAllowance: { pools: [{ remainingCredits: 1_000, resetAtMs: null }] } },
    });
    const preconditions = JSON.parse(
      (await http({ port: core.port, path: '/api/v1/p5/external-search/authorization/preconditions', headers: readHeaders })).body,
    ) as {
      authorizationGeneration: number;
      p5Revision: number;
      automaticSearchRevision: number;
      profileGeneration: number;
      dataPermissionGeneration: number;
      deletionGeneration: number;
      restoreEpoch: number;
    };
    const approved = await post(core, commandHeaders, '/api/v1/p5/external-search/authorization', {
      commandId: 'external-execution-approval',
      approvalText: 'Allow this public evidence search and readable excerpt for seven days.',
      scope: {
        allowedGapTargetKinds: ['USER_REQUEST'],
        queryPayloadClass: 'PUBLIC_ABSTRACTED_GAP_V1',
        allowRawUserTerms: false,
        providerApiDestinationFingerprint: profile.body.destinationFingerprint,
        resultFetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
        hostAllowlist: [],
        allowedMediaTypes: ['text/plain'],
        maxRepresentationBytes: 100_000,
        retentionPolicy: { kind: 'EXCERPT', maxDurationDays: 7 },
        validUntilMs: null,
      },
      expectedAuthorizationGeneration: preconditions.authorizationGeneration,
      expectedP5Revision: preconditions.p5Revision,
      expectedAutomaticSearchRevision: preconditions.automaticSearchRevision,
      expectedProfileGeneration: preconditions.profileGeneration,
      expectedDataPermissionGeneration: preconditions.dataPermissionGeneration,
      expectedDeletionGeneration: preconditions.deletionGeneration,
      expectedRestoreEpoch: preconditions.restoreEpoch,
    });
    expect(approved).toMatchObject({ status: 200, body: { state: 'ACTIVE' } });
    const generations = core.stack.dataLifecycle.ownerGenerations();
    const requested = await post(core, commandHeaders, '/api/v1/p5/external-search/requests', {
      commandId: randomUUID(),
      cognitionId: standard.cognitionId,
      expectedRevisionId: standard.revisionId,
      requirementOrdinal: 0,
      requestText: 'Please search external evidence for this maintenance requirement.',
      publicQuestion: 'dependency choices primary maintenance records',
      publicQuestionPubliclyApproved: true,
      expectedP5Revision: 1,
      expectedDataPermissionGeneration: generations.permissionGeneration,
      expectedDeletionGeneration: generations.deletionGeneration,
      expectedRestoreEpoch: 0,
    });
    expect(requested).toMatchObject({
      status: 200,
      body: { admission: { status: 'DENIED', denialReasons: ['MODEL_RELEVANCE_GRANT_DENIED'] } },
    });
    expect(calls).toHaveLength(1);
    core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: modelProfile.profileId,
        profileGeneration: modelProfile.generation,
        modelRole: 'LLM',
        modelPurpose: 'EXTERNAL_EVIDENCE_RELEVANCE',
        destinationFingerprint: modelProfile.destinationFingerprint,
      }),
    });
    expect(core.stack.dataLifecycle.ownerGenerations().permissionGeneration).toBeGreaterThan(generations.permissionGeneration);
    const gap = requested.body.gap as { gapId: string; generation: number; sourceCutDigest: string };
    const plan = requested.body.plan as { planId: string; canonicalDigest: string };
    const started = await post(core, commandHeaders, '/api/v1/p5/external-search/operations', {
      gapId: gap.gapId,
      gapGeneration: gap.generation,
      planId: plan.planId,
      planDigest: plan.canonicalDigest,
    });
    expect(started).toMatchObject({ status: 200, body: { status: 'QUEUED', sendIntentCount: 0 } });
    const operationId = started.body.operationId as string;
    expect(await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] })).toBeGreaterThan(0);
    expect(modelCalls).toEqual(['sapilume_external_evidence_relevance']);
    expect(modelSpanBodies).toEqual([['Readable public maintenance evidence.', 'Second exact paragraph.']]);
    const read = await http({ port: core.port, path: `/api/v1/p5/external-search/operations/${operationId}`, headers: readHeaders });
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body)).toMatchObject({
      status: 'COMPLETED',
      terminalReason: 'READABLE_WEB_SOURCE',
      sendIntentCount: 1,
      fetchCount: 1,
      readableSourceCount: 1,
    });
    const resultView = await http({ port: core.port, path: `/api/v1/p5/external-search/operations/${operationId}/results`, headers: readHeaders });
    expect(resultView.status).toBe(200);
    expect(JSON.parse(resultView.body)).toMatchObject([{ title: 'Public maintenance report', fetchState: 'FETCHED', rejectionReason: null }]);
    expect(calls).toEqual([
      { method: 'GET', url: 'https://api.tavily.com/usage' },
      { method: 'POST', url: 'https://api.tavily.com/search' },
      { method: 'GET', url: 'https://evidence.example/robots.txt' },
      { method: 'GET', url: 'https://evidence.example/report' },
    ]);
    expect(received).toMatchObject([
      { method: 'GET', path: '/usage', authorization: `Bearer ${secret}`, body: '' },
      { method: 'POST', path: '/search', authorization: `Bearer ${secret}` },
      { method: 'GET', path: '/robots.txt', authorization: undefined, body: '' },
      { method: 'GET', path: '/report', authorization: undefined, body: '' },
    ]);
    expect(JSON.parse(received[1]!.body)).toMatchObject({ search_depth: 'basic', include_answer: false, include_raw_content: false });
    expect(modelCalls).toEqual(['sapilume_external_evidence_relevance']);
    expect(core.stack.db.all('SELECT state FROM cg_external_evidence_relation_attempts WHERE operation_id = ?', operationId)).toEqual([{ state: 'SUCCEEDED' }]);
    expect(core.stack.db.get('SELECT state FROM cg_evidence_gaps WHERE gap_id = ?', gap.gapId)).toEqual({ state: 'ADDRESSED' });
    expect(core.stack.db.get('SELECT state, reason_code FROM cg_external_evidence_settlements WHERE operation_id = ?', operationId)).toEqual({
      state: 'ADDRESSED',
      reason_code: 'FULL_COVERAGE',
    });
    const savedPlan = await http({
      port: core.port,
      path: `/api/v1/cognition/judgment-standards/${standard.cognitionId}/external-evidence-plan?requirementOrdinal=0`,
      headers: readHeaders,
    });
    expect(savedPlan.status).toBe(200);
    expect(JSON.parse(savedPlan.body)).toMatchObject({ gap: { gapId: gap.gapId, state: 'ADDRESSED' }, plan: { planId: plan.planId } });
    const savedOperation = await http({
      port: core.port,
      path: `/api/v1/p5/external-search/plans/${plan.planId}/operation`,
      headers: readHeaders,
    });
    expect(savedOperation.status).toBe(200);
    expect(JSON.parse(savedOperation.body)).toMatchObject({ operationId, status: 'COMPLETED' });
    const supportRoot = mkdtempSync(join(tmpdir(), 'sapilume-p5-support-scan-'));
    roots.push(supportRoot);
    const supportPreview = await core.stack.supportBundle.preview();
    const supportFile = join(supportRoot, 'support.json');
    await core.stack.supportBundle.create({ previewId: supportPreview.previewId, destinationPath: supportFile });
    const supportBytes = readFileSync(supportFile);
    expect(() => scanSupportBundle(supportBytes)).not.toThrow();
    const activity = JSON.stringify(core.stack.db.all('SELECT * FROM app_activity_log'));
    const networkUrls = JSON.stringify(calls);
    for (const sensitive of [secret, 'dependency choices primary maintenance records', 'Readable public maintenance evidence.']) {
      expect(supportBytes.toString('utf8')).not.toContain(sensitive);
      expect(activity).not.toContain(sensitive);
      expect(networkUrls).not.toContain(sensitive);
    }
    const receipt = core.stack.sourceEvidence.web.sourcesForOperation(operationId)[0]!;
    const exact = core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [receipt.evidenceSpanId] });
    expect(exact.spans[0]?.quote).toBe('Readable public maintenance evidence.');
    expect(JSON.stringify(exact)).not.toContain('Provider snippet only');
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    const library = await http({ port: core.port, path: '/api/v1/sources?sourceKind=WEB', headers: readHeaders });
    expect(library.status).toBe(200);
    expect(JSON.parse(library.body)).toMatchObject({ rows: [{ sourceId: receipt.sourceId, sourceKind: 'WEB' }] });
    const sourceDetail = await http({
      port: core.port,
      path: `/api/v1/sources/${receipt.sourceId}?evidenceSpanId=${receipt.evidenceSpanId}`,
      headers: readHeaders,
    });
    expect(sourceDetail.status).toBe(200);
    expect(JSON.parse(sourceDetail.body)).toMatchObject({
      sourceKind: 'WEB',
      web: { canonicalUrl: 'https://evidence.example/report', retentionClass: 'EXCERPT', licensingClass: 'DECLARED_CC0' },
      spans: expect.arrayContaining([expect.objectContaining({ evidenceSpanId: receipt.evidenceSpanId, quote: 'Readable public maintenance evidence.' })]),
    });
    const retention = core.stack.db.get<{ retention_class: string; retrieved_at_ms: number; expires_at_ms: number }>(
      'SELECT retention_class, retrieved_at_ms, expires_at_ms FROM se_web_source_receipts WHERE operation_id = ?',
      operationId,
    );
    expect(retention?.retention_class).toBe('EXCERPT');
    expect(retention!.expires_at_ms - retention!.retrieved_at_ms).toBe(7 * 86_400_000);
    expect(JSON.stringify(core.stack.db.all('SELECT * FROM se_external_search_attempts'))).not.toContain(secret);
    const laterContext = await requestContextAfterExternalEvidence(core);
    expect(laterContext?.decisionSupport?.frame.standards).toContainEqual(expect.objectContaining({ revisionId: standard.revisionId }));
    expect(core.stack.db.get('SELECT state FROM cg_evidence_gaps WHERE gap_id = ?', gap.gapId)).toEqual({ state: 'ADDRESSED' });
    const nextGenerations = core.stack.dataLifecycle.ownerGenerations();
    const nextRequest = await post(core, commandHeaders, '/api/v1/p5/external-search/requests', {
      commandId: randomUUID(),
      cognitionId: standard.cognitionId,
      expectedRevisionId: standard.revisionId,
      requirementOrdinal: 0,
      requestText: 'Please search external evidence in another public maintenance record.',
      publicQuestion: 'dependency maintenance archival report',
      publicQuestionPubliclyApproved: true,
      expectedP5Revision: 1,
      expectedDataPermissionGeneration: nextGenerations.permissionGeneration,
      expectedDeletionGeneration: nextGenerations.deletionGeneration,
      expectedRestoreEpoch: 0,
    });
    expect(nextRequest).toMatchObject({ status: 200, body: { admission: { status: 'ADMITTED' } } });
    const nextGap = nextRequest.body.gap as { gapId: string; generation: number };
    const nextPlan = nextRequest.body.plan as { planId: string; canonicalDigest: string };
    const queued = await post(core, commandHeaders, '/api/v1/p5/external-search/operations', {
      gapId: nextGap.gapId,
      gapGeneration: nextGap.generation,
      planId: nextPlan.planId,
      planDigest: nextPlan.canonicalDigest,
    });
    expect(queued).toMatchObject({ status: 200, body: { status: 'QUEUED' } });
    const queuedOperationId = queued.body.operationId as string;
    const refreshed = await post(core, commandHeaders, '/api/v1/p5/external-search/profile/allowance/refresh', {
      expectedGeneration: 1,
    });
    expect(refreshed).toMatchObject({ status: 200, body: { generation: 1 } });
    expect(
      JSON.parse((await http({ port: core.port, path: `/api/v1/p5/external-search/operations/${queuedOperationId}`, headers: readHeaders })).body),
    ).toMatchObject({ status: 'QUEUED', terminalReason: null });
    expect(calls).toHaveLength(5);
    relevanceMode = 'UNRELATED';
    expect(await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] })).toBeGreaterThan(0);
    expect(
      JSON.parse((await http({ port: core.port, path: `/api/v1/p5/external-search/operations/${queuedOperationId}`, headers: readHeaders })).body),
    ).toMatchObject({ status: 'COMPLETED', sendIntentCount: 2, readableSourceCount: 1 });
    expect(core.stack.db.get('SELECT state, generation FROM cg_evidence_gaps WHERE gap_id = ?', nextGap.gapId)).toEqual({
      state: 'CLOSED_UNRESOLVED',
      generation: 2,
    });
    expect(core.stack.db.get('SELECT state, reason_code FROM cg_external_evidence_settlements WHERE operation_id = ?', queuedOperationId)).toEqual({
      state: 'CLOSED_UNRESOLVED',
      reason_code: 'NO_QUALIFYING_EVIDENCE',
    });
    expect(calls).toHaveLength(9);
    expect(modelCalls).toEqual(Array(2).fill('sapilume_external_evidence_relevance'));
    expect(core.stack.db.all('SELECT relation FROM cg_external_evidence_relation_candidates WHERE operation_id = ?', queuedOperationId)).toEqual(
      Array(2).fill({ relation: 'UNRELATED' }),
    );
    relevanceMode = 'PARTIAL';
    const partialGenerations = core.stack.dataLifecycle.ownerGenerations();
    const partialRequest = await post(core, commandHeaders, '/api/v1/p5/external-search/requests', {
      commandId: randomUUID(),
      cognitionId: standard.cognitionId,
      expectedRevisionId: standard.revisionId,
      requirementOrdinal: 0,
      requestText: 'Please search external evidence for a narrower maintenance record.',
      publicQuestion: 'public dependency maintenance evidence for partial coverage',
      publicQuestionPubliclyApproved: true,
      expectedP5Revision: 1,
      expectedDataPermissionGeneration: partialGenerations.permissionGeneration,
      expectedDeletionGeneration: partialGenerations.deletionGeneration,
      expectedRestoreEpoch: 0,
    });
    expect(partialRequest).toMatchObject({ status: 200, body: { admission: { status: 'ADMITTED' } } });
    const partialGap = partialRequest.body.gap as { gapId: string; generation: number };
    const partialPlan = partialRequest.body.plan as { planId: string; canonicalDigest: string };
    const partialStarted = await post(core, commandHeaders, '/api/v1/p5/external-search/operations', {
      gapId: partialGap.gapId,
      gapGeneration: partialGap.generation,
      planId: partialPlan.planId,
      planDigest: partialPlan.canonicalDigest,
    });
    expect(partialStarted).toMatchObject({ status: 200, body: { status: 'QUEUED' } });
    await vi.waitFor(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        const operation = await http({
          port: core.port,
          path: `/api/v1/p5/external-search/operations/${partialStarted.body.operationId}`,
          headers: readHeaders,
        });
        expect(JSON.parse(operation.body)).toMatchObject({ status: 'COMPLETED' });
        expect(core.stack.db.get('SELECT state FROM cg_evidence_gaps WHERE gap_id = ?', partialGap.gapId)).toEqual({ state: 'PARTIALLY_ADDRESSED' });
      },
      { timeout: 5_000 },
    );
    expect(
      core.stack.db.get('SELECT state, reason_code FROM cg_external_evidence_settlements WHERE operation_id = ?', partialStarted.body.operationId as string),
    ).toEqual({
      state: 'PARTIALLY_ADDRESSED',
      reason_code: 'PARTIAL_COVERAGE',
    });
    expect(modelCalls).toEqual(Array(3).fill('sapilume_external_evidence_relevance'));
    expect(
      core.stack.db.get<{ count: number }>('SELECT count(*) AS count FROM cg_external_evidence_relation_candidates WHERE source_id = ?', receipt.sourceId)
        ?.count,
    ).toBeGreaterThan(0);
    core.stack.db.run('UPDATE se_web_source_receipts SET expires_at_ms = ? WHERE source_id = ?', Date.now() - 1, receipt.sourceId);
    const expired = core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [receipt.evidenceSpanId] });
    expect(expired.spans[0]?.quote).toBe('');
    expect((await http({ port: core.port, path: `/api/v1/sources/${receipt.sourceId}`, headers: readHeaders })).status).toBe(404);
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(core.stack.db.get('SELECT lifecycle_state FROM se_sources WHERE source_id = ?', receipt.sourceId)).toEqual({ lifecycle_state: 'CONTENT_REMOVED' });
    expect(core.stack.db.get('SELECT count(*) AS count FROM cg_external_evidence_relation_candidates WHERE source_id = ?', receipt.sourceId)).toEqual({
      count: 0,
    });
    expect(core.stack.db.get('SELECT state FROM cg_evidence_gaps WHERE gap_id = ?', gap.gapId)).toEqual({ state: 'OPEN' });
    expect(core.stack.db.get('SELECT source_cut_digest FROM cg_evidence_gaps WHERE gap_id = ?', gap.gapId)).toEqual({ source_cut_digest: gap.sourceCutDigest });
    const afterDeletion = core.stack.dataLifecycle.ownerGenerations();
    const staleAuthorization = await post(core, commandHeaders, '/api/v1/p5/external-search/requests', {
      commandId: randomUUID(),
      cognitionId: standard.cognitionId,
      expectedRevisionId: standard.revisionId,
      requirementOrdinal: 0,
      requestText: 'Please search external evidence in one more public maintenance record.',
      publicQuestion: 'public maintenance record for dependency choice',
      publicQuestionPubliclyApproved: true,
      expectedP5Revision: 1,
      expectedDataPermissionGeneration: afterDeletion.permissionGeneration,
      expectedDeletionGeneration: afterDeletion.deletionGeneration,
      expectedRestoreEpoch: 0,
    });
    expect(staleAuthorization).toMatchObject({ status: 200, body: { admission: { status: 'DENIED', denialReasons: ['AUTHORIZATION_STALE'] } } });
    expect(calls).toHaveLength(13);
  });
});

describe('judgment review routes', () => {
  it('keeps trigger, render, exact answer and finding on one authenticated chain', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    expect(
      await post(core, commandHeaders, '/api/v1/p5/settings', {
        p5Enabled: true,
        judgmentStandardFormationEnabled: true,
        proactiveReviewEnabled: true,
        expectedP5Revision: 0,
        expectedJudgmentStandardFormationRevision: 0,
        expectedProactiveReviewRevision: 0,
      }),
    ).toMatchObject({ status: 200, body: { proactiveReviewEnabled: true } });
    const created = await post(core, commandHeaders, '/api/v1/cognition/judgment-standards', {
      commandId: randomUUID(),
      normativeText: 'I check maintenance history before selecting a production dependency.',
      payload,
      temporalValidity: { kind: 'STANDING' },
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    });
    expect(created.status).toBe(200);
    const standard = created.body.standard as { revisionId: string };
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    const run = core.stack.agentRuntime.ensureNativeRun({
      turnId: 'review-http-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'review-http-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'review-http-session',
      nativeTurnId: 'review-http-native-turn',
    }).record;
    const feedback = core.stack.runFeedback.record({
      userId: core.stack.userControl.getState().userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: '“I check maintenance history before selecting a production dependency.”这条规则不适用',
    });
    expect(feedback.judgmentAttribution?.kind).toBe('REJECTS_STANDARD');
    const listed = await http({ port: core.port, path: '/api/v1/cognition/judgment-reviews', headers: readHeaders });
    expect(listed.status).toBe(200);
    const opportunities = JSON.parse(listed.body) as Array<{ opportunityId: string; generation: number; target: { judgmentRevisionId: string } }>;
    expect(opportunities).toHaveLength(1);
    expect(opportunities[0]!.target.judgmentRevisionId).toBe(standard.revisionId);
    const opportunity = opportunities[0]!;
    const url = `/api/v1/cognition/judgment-reviews/${opportunity.opportunityId}`;
    expect(
      (
        await post(core, { ...readHeaders, 'content-type': 'application/json' }, `${url}/prepare`, {
          expectedGeneration: opportunity.generation,
          safeToInterrupt: true,
        })
      ).status,
    ).toBe(403);
    const prepared = await post(core, commandHeaders, `${url}/prepare`, {
      expectedGeneration: opportunity.generation,
      safeToInterrupt: true,
    });
    expect(prepared).toMatchObject({ status: 200, body: { state: 'DELIVERY_UNCONFIRMED' } });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ct_p5_review_render_receipts')).toEqual({ count: 0 });
    const rendered = await post(core, commandHeaders, `${url}/render`, {
      expectedGeneration: prepared.body.generation,
      presentationRef: prepared.body.presentationRef,
    });
    expect(rendered).toMatchObject({ status: 200, body: { state: 'OFFERED' } });
    const answered = await post(core, commandHeaders, `${url}/answers`, {
      expectedGeneration: rendered.body.generation,
      commandId: randomUUID(),
      text: 'Missing: Use primary maintenance records',
    });
    expect(answered).toMatchObject({ status: 200, body: { state: 'ANSWERED' } });
    expect(await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] })).toBeGreaterThan(0);
    expect(core.stack.judgmentReviews.findingFor(opportunity.opportunityId)).toMatchObject({ items: [{ kind: 'MISSING', requirementOrdinal: 0 }] });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_evidence_gaps WHERE target_kind = ?', 'REVIEW_FINDING_ITEM')).toEqual({ count: 1 });
    const findings = await http({ port: core.port, path: '/api/v1/cognition/judgment-reviews/findings', headers: readHeaders });
    expect(findings.status).toBe(200);
    expect(JSON.parse(findings.body)).toMatchObject([
      {
        opportunityId: opportunity.opportunityId,
        items: [{ kind: 'MISSING', requirementDescription: 'Use primary maintenance records' }],
      },
    ]);
    const secondFeedback = core.stack.runFeedback.record({
      userId: core.stack.userControl.getState().userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: '“I check maintenance history before selecting a production dependency.”这条规则不适用，因为条件改变了',
    });
    const pending = core.stack.judgmentReviews.list().find((item) => item.triggerRef === secondFeedback.evidenceSpanId);
    expect(pending?.state).toBe('PENDING');
    expect(
      await post(core, commandHeaders, '/api/v1/p5/settings', {
        p5Enabled: true,
        judgmentStandardFormationEnabled: true,
        disabledReviewKinds: ['CONTESTED'],
        expectedP5Revision: 1,
        expectedJudgmentStandardFormationRevision: 1,
        expectedDisabledReviewKindsRevision: 0,
      }),
    ).toMatchObject({ status: 200, body: { disabledReviewKinds: ['CONTESTED'] } });
    expect(core.stack.judgmentReviews.require(pending!.opportunityId)).toMatchObject({ state: 'DISMISSED', reason: 'DISABLED_BY_USER' });
    expect(
      await post(core, commandHeaders, '/api/v1/p5/settings', {
        p5Enabled: true,
        judgmentStandardFormationEnabled: true,
        proactiveReviewEnabled: false,
        expectedP5Revision: 1,
        expectedJudgmentStandardFormationRevision: 1,
        expectedProactiveReviewRevision: 1,
      }),
    ).toMatchObject({ status: 200, body: { proactiveReviewEnabled: false } });
    expect(core.stack.judgmentReviews.require(pending!.opportunityId)).toMatchObject({ state: 'DISMISSED', reason: 'DISABLED_BY_USER' });
    expect(core.stack.judgmentReviews.require(opportunity.opportunityId).state).toBe('COMPLETED');
  });
});
