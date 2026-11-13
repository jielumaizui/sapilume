import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EvidenceAnswerStage } from '../../../dist/modules/context/evidence-answer-stage.js';
import { HybridRetrievalSelector } from '../../../dist/modules/context/hybrid-retrieval-selector.js';
import type { RunningCore } from '../../composition/root.js';
import type { PreparedContextPack } from '../../modules/context/context-contract.js';
import { renderContextLine } from '../../modules/context/context-selection-renderer.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { startCapabilityHttpFixture } from '../../test-support/capability-http-fixture.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { requestSourceBoundContext } from '../../test-support/source-bound-context-fixture.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function scenario() {
  const text = 'Synthetic deployment policy permits rollback only inside the staging window.';
  const fixture = await startCapabilityHttpFixture(roots, cores, undefined, undefined, undefined, (request) => ({
    interpretations: [
      {
        statement: text,
        type: 'WorldClaim',
        targetSpanIds: request.spans.map((span) => span.spanId),
        sourceRevisionIds: [...new Set(request.spans.map((span) => span.sourceRevisionId))],
        applicability: {
          summary: 'deployment policy',
          activities: ['rollback'],
          objects: ['仅限测试🧭'],
          toolsTechnologies: [],
          environments: ['staging'],
          audiences: [],
        },
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        assertionStatus: 'AUTO_DERIVED',
        confidence: 0.9,
        rationaleSummary: 'Explicit synthetic policy.',
        relations: [],
      },
    ],
  }));
  const { core, active } = fixture;
  const { userControl, dataLifecycle, sourceEvidence, commandRouter, cognition } = core.stack;
  const userId = userControl.getState().userId;
  dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: active.profileId,
      profileGeneration: active.generation,
      modelRole: 'LLM',
      modelPurpose: 'COGNITION_INTERPRETATION',
      destinationFingerprint: active.destinationFingerprint,
    }),
  });
  const commandId = randomUUID();
  const source = sourceEvidence.runFeedback.record({
    sourceId: sourceEvidence.runFeedback.allocateSourceId(),
    userId,
    commandId,
    judgmentStandardCommandId: commandId,
    text,
    permissionGeneration: 1,
    fingerprint: `cr01-${commandId}`,
  }).record;
  const callerIdempotencyKey = randomUUID();
  await commandRouter.submitBrowserCommand({
    kind: 'REMEMBER',
    commandText: 'Remember the synthetic deployment policy.',
    callerIdempotencyKey,
    targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
  });
  await fixture.run();
  const receipt = commandRouter.browserCommandReceipt(callerIdempotencyKey);
  expect(receipt, JSON.stringify(receipt)).toMatchObject({ finalResult: 'SAVED' });
  await vi.waitUntil(
    async () => {
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
      return core.stack.cognitionLexicalIndex.projectionStatus().isCurrent;
    },
    { timeout: 2000, interval: 1 },
  );
  const candidates = cognition.readCurrent(cognition.listCurrentRevisionRefs().map(({ revisionId }) => revisionId));
  expect(candidates).toHaveLength(1);
  const candidate = candidates[0]!;
  const connection = userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE)!;
  const grant = dataLifecycle.grantUse({ useKind: 'CONTEXT_DELIVERY', userId, scope: exactDataUseScope({ agent: connection.agentRegistrationId }) });
  const nativeTurnId = randomUUID();
  const controller = new AbortController();
  const input = {
    turnId: nativeTurnId,
    nativeTurnId,
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'cr01-isolated-codex',
    agentSessionGeneration: 1,
    nativeSessionId: randomUUID(),
    userId,
    contextPermissionGeneration: grant.generation,
    conversationCaptureGeneration: 0,
    deletionGenerationObserved: 0,
    taskText: 'What is the synthetic deployment policy rollback window?',
    currentCwd: '/synthetic/p4-context',
    signal: controller.signal,
  };
  return { ...fixture, input, candidate, controller, grant };
}

it.each(['replay', 'cancel-admission', 'deadline', 'grant'] as const)(
  'keeps the compiled Core and real Context worker consistent through %s',
  async (mode) => {
    const f = await scenario();
    const { context, db, agentRuntime, dataLifecycle } = f.core.stack;
    let current = true;
    const answer = vi.spyOn(EvidenceAnswerStage.prototype, 'answer').mockImplementation(async (input) => {
      expect(input.candidates.map(({ revision }) => revision.revisionId)).toContain(f.candidate.revisionId);
      return {
        kind: 'ANSWER',
        claims: [{ text: 'Synthetic staging rollback.', evidenceSpanIds: [f.candidate.evidenceRefs[0]!.evidenceSpanId] }],
        qualificationId: 'synthetic-cr01-qualification',
        bindingDigest: 'b'.repeat(64),
        retrievalMode: 'L1V0N0R0',
        permissionId: 'synthetic-cr01-grant',
        permissionGeneration: 1,
      };
    });
    const qualification = vi.spyOn(EvidenceAnswerStage.prototype, 'isCurrent').mockImplementation((value) => value.kind === 'EVIDENCE_LIST_ONLY' || current);
    const selected = vi.spyOn(HybridRetrievalSelector.prototype, 'select');
    const prepare = context.prepare.bind(context);
    let prepared: PreparedContextPack | undefined;
    const boundary = vi.spyOn(context, 'prepare').mockImplementation(async (input) => {
      prepared = await prepare(input);
      expect(prepared.evidenceAnswer.kind).toBe('ANSWER');
      expect(prepared.renderedContent).toContain(renderContextLine(f.candidate));
      current = false;
      if (mode === 'cancel-admission') f.controller.abort();
      if (mode === 'deadline') await new Promise((resolve) => setTimeout(resolve, Math.max(0, input.deadlineMs - performance.now()) + 5));
      if (mode === 'grant') dataLifecycle.revokeGrant(f.grant.permissionId);
      return prepared;
    });
    const disposition = (): 'ALLOWED' | 'REJECTED' => (f.controller.signal.aborted ? 'REJECTED' : 'ALLOWED');
    const delivered = await requestSourceBoundContext(f.core, f.input, disposition);
    expect(selected).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(boundary).toHaveBeenCalledTimes(1);
    const expected = mode === 'replay' ? 'PREPARED' : mode === 'deadline' ? 'TIMEOUT' : 'REJECTED';
    expect(delivered.delivery.outcome).toBe(expected);
    expect(db.get('SELECT count(*) AS n FROM ct_context_packs WHERE pack_id=?', prepared!.packId)).toEqual({ n: Number(mode === 'replay') });
    expect(db.get('SELECT count(*) AS n FROM ct_context_evidence_answer_claims WHERE pack_id=?', prepared!.packId)).toEqual({ n: 0 });
    expect(db.get('SELECT count(*) AS n FROM ct_context_evidence_answer_citations WHERE pack_id=?', prepared!.packId)).toEqual({ n: 0 });
    expect(db.get('SELECT count(*) AS n FROM ct_model_route_inflight')).toEqual({ n: 0 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    if (mode !== 'replay') {
      expect(delivered.delivery.contextPackIdentity).toBeNull();
      return;
    }
    if (!('content' in delivered)) throw new Error('Expected committed delivery');
    const content = delivered.content;
    expect(content).toContain(renderContextLine(f.candidate));
    expect(content).not.toContain('Sapilume evidence answer:');
    expect(Buffer.byteLength(content!, 'utf8')).toBeLessThanOrEqual(2200);
    const explanation = context.explain({ packId: prepared!.packId });
    expect(explanation).toMatchObject({
      evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' },
      decisions: [{ revisionId: f.candidate.revisionId, delivery: { renderedLine: true, usedForQa: true } }],
    });
    const replay = await agentRuntime.requestContextForRun(f.input, disposition);
    expect(replay).toHaveProperty('content', content);
    expect(replay.delivery).toEqual(delivered.delivery);
    expect(boundary).toHaveBeenCalledTimes(1);
    const saved = db.get('SELECT * FROM ct_context_packs WHERE pack_id=?', prepared!.packId);
    const frame = db.get('SELECT * FROM ct_context_selection_frames WHERE pack_id=?', prepared!.packId);
    answer.mockRestore();
    qualification.mockRestore();
    selected.mockRestore();
    boundary.mockRestore();
    await f.core.close();
    cores.splice(cores.indexOf(f.core), 1);
    const { startCore } = await import('../../../dist/composition/root.js');
    const reopened = (await startCore({
      dataDir: f.platform.defaultDataDir(),
      uiDir: join(dirname(f.platform.defaultDataDir()), 'ui'),
      platform: f.platform,
      modelTransport: f.transport,
      port: await freePort(),
      autoOpen: false,
      ...ISOLATED_AGENT_PROBES,
    })) as unknown as RunningCore;
    cores.push(reopened);
    await reopened.stack.stopBackgroundWork();
    const frozen = reopened.stack.context.readFrozen({
      runId: delivered.record.runId,
      nativeTurnId: f.input.nativeTurnId,
      packIdentity: delivered.delivery.contextPackIdentity!,
    });
    expect(frozen?.content).toBe(content);
    expect(reopened.stack.context.explain({ packId: prepared!.packId })).toEqual(explanation);
    expect(reopened.stack.db.get('SELECT * FROM ct_context_packs WHERE pack_id=?', prepared!.packId)).toEqual(saved);
    expect(reopened.stack.db.get('SELECT * FROM ct_context_selection_frames WHERE pack_id=?', prepared!.packId)).toEqual(frame);
    const restartedReplay = await reopened.stack.agentRuntime.requestContextForRun(f.input, disposition);
    expect(restartedReplay).toHaveProperty('content', content);
    expect(restartedReplay.delivery).toEqual(delivered.delivery);
  },
  15000,
);
