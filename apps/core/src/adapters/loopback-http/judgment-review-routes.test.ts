import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { judgmentHttpPayload as payload, startJudgmentHttpFixture } from '../../test-support/judgment-http-fixture.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});
const fixture = () => startJudgmentHttpFixture(roots, cores);

async function post(core: RunningCore, headers: Record<string, string>, path: string, body: unknown) {
  const response = await http({ port: core.port, path, method: 'POST', headers, body: JSON.stringify(body) });
  return { status: response.status, body: JSON.parse(response.body) as Record<string, unknown> };
}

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
