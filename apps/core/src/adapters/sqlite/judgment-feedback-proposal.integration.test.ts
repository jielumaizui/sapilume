import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelTransport } from '../remote-model/openai-compatible-transport.js';
import { startCore, type RunningCore } from '../../composition/root.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { JudgmentStandardPayloadV1 } from '../../modules/cognition/judgment-standard-contract.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

it('lets only two real exact USER signals satisfy the proposal review gate without moving current', async () => {
  const normativeText = 'I agree that when choosing a production dependency I check maintenance history and exit cost.';
  const payload: JudgmentStandardPayloadV1 = {
    trigger: {
      decisionDomain: 'production dependency',
      situationSummary: 'Choose a production dependency',
      requiredCues: ['maintenance history', 'exit cost'],
      excludedCues: [],
    },
    judgmentMoves: [{ kind: 'CHECK', prompt: 'Check maintenance history and exit cost', materiality: 'REQUIRED' }],
    evidenceRequirements: [
      {
        role: 'CHALLENGE',
        description: 'Find an independent counterexample',
        acceptableSourceKindIds: ['USER_COMMAND'],
        minIndependentGroups: 1,
        requiresObjectiveObservation: false,
      },
    ],
    applicability: {
      summary: 'production dependency',
      activities: ['choosing'],
      objects: ['dependency'],
      toolsTechnologies: [],
      environments: [],
      audiences: [],
    },
    recommendedObservation: null,
  };
  const transport: ModelTransport = async (_url, init) => {
    const body = JSON.parse(init.body) as { model: string; messages: readonly { content: string }[] };
    const request = JSON.parse(body.messages[1]!.content) as {
      modelPurpose?: string;
      spans: readonly { spanId: string; sourceRevisionId: string; role: string; text: string }[];
    };
    const extraction = request.modelPurpose === 'JUDGMENT_STANDARD_EXTRACTION';
    const spans = extraction ? request.spans : request.spans.slice(0, 1);
    const content = {
      interpretations: [
        {
          statement: extraction ? normativeText : 'The synthetic test orchard has three trees.',
          type: extraction ? 'UserDecision' : 'WorldClaim',
          targetSpanIds: spans.map((span) => span.spanId),
          sourceRevisionIds: [...new Set(spans.map((span) => span.sourceRevisionId))],
          applicability: extraction
            ? payload.applicability
            : {
                summary: 'Synthetic profile verification',
                activities: ['model profile verification'],
                objects: ['synthetic orchard'],
                toolsTechnologies: [],
                environments: ['test'],
                audiences: [],
              },
          allowedInfluence: ['RETRIEVAL'],
          temporalValidity: { kind: 'STANDING' },
          assertionStatus: 'AUTO_DERIVED',
          confidence: 0.99,
          rationaleSummary: 'Synthetic exact-reference interpretation.',
          relations: [],
          ...(extraction
            ? {
                judgmentStandard: {
                  payload,
                  authorEvidenceSpanId: spans.find((span) => span.role === 'USER' && span.text.includes(normativeText))?.spanId ?? null,
                  applicabilityEvidenceSpanIds: [spans[0]!.spanId],
                },
              }
            : {}),
        },
      ],
    };
    return new Response(
      JSON.stringify({
        model: body.model,
        system_fingerprint: 'p5-04-synthetic',
        choices: [{ message: { content: JSON.stringify(content) } }],
        usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p5-signal-proposal-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const core = await startCore({
    dataDir,
    uiDir,
    platform: new FakePlatformAdapter(dataDir),
    port: await freePort(),
    autoOpen: false,
    modelTransport: transport,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(core);
  core.stack.userControl.acknowledgeBookmark();
  core.stack.userControl.completeOnboarding('en');
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
  });
  const standard = core.stack.judgmentStandards.create({
    commandId: randomUUID(),
    normativeText,
    payload,
    temporalValidity: { kind: 'STANDING' },
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  }).standard;
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('isolated Codex registration missing');
  const run = core.stack.agentRuntime.ensureNativeRun({
    turnId: randomUUID(),
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'p5-signal-proposal',
    agentSessionGeneration: 1,
    nativeSessionId: randomUUID(),
    nativeTurnId: randomUUID(),
  }).record;
  const userId = core.stack.userControl.getState().userId;
  const texts = [
    normativeText,
    `${normativeText} This was useful in a second independent decision.`,
    `${normativeText} I need more evidence in a third independent decision.`,
  ];
  const repeated = texts.map((text) => core.stack.runFeedback.record({ userId, runId: run.runId, exposureId: null, commandId: randomUUID(), text }));
  expect(
    core.stack.db.all('SELECT DISTINCT origin_run_id FROM se_user_command_receipts WHERE source_id IN (?, ?, ?)', ...repeated.map((item) => item.sourceId)),
  ).toEqual([{ origin_run_id: run.runId }]);
  const deletion = core.stack.dataLifecycle.beginAgentRunDeletion({
    operationId: randomUUID(),
    runId: run.runId,
    runKey: run.runKey,
    requestFingerprint: createHash('sha256').update(run.runId).digest('hex'),
  });
  expect(core.stack.dataLifecycle.driveAgentRunDeletion(deletion.operationId).status).toBe('COMPLETED');
  expect(core.stack.sourceEvidence.inspectSource(repeated[0]!.sourceId)?.source.lifecycleState).toBe('ACTIVE');
  expect(core.stack.agentRuntime.feedback.linkedRunsForSource(repeated[0]!.sourceId)).toEqual([]);
  expect(
    new Set(core.stack.sourceEvidence.evidenceProvenance(repeated.map((item) => item.evidenceSpanId)).items.map((item) => item.decisionEpisodeKey)).size,
  ).toBe(1);
  const feedback = texts.map((text) => {
    const distinctRun = core.stack.agentRuntime.ensureNativeRun({
      turnId: randomUUID(),
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p5-signal-proposal',
      agentSessionGeneration: 1,
      nativeSessionId: randomUUID(),
      nativeTurnId: randomUUID(),
    }).record;
    return core.stack.runFeedback.record({ userId, runId: distinctRun.runId, exposureId: null, commandId: randomUUID(), text });
  });
  expect(
    new Set(core.stack.sourceEvidence.evidenceProvenance(feedback.map((item) => item.evidenceSpanId)).items.map((item) => item.decisionEpisodeKey)).size,
  ).toBe(3);
  expect(feedback.map((item) => item.judgmentAttribution?.kind)).toEqual(['AFFIRMS_STANDARD', 'AFFIRMS_STANDARD', 'REQUESTS_MORE_EVIDENCE']);
  await vi.waitFor(async () => {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(core.stack.readModelStatus.status('sources').readiness).toBe('CURRENT');
    expect(core.stack.cognitionLexicalIndex.projectionStatus().readiness).toBe('CURRENT');
  });

  const saved = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://p5-04-model.example.test/v1/chat/completions',
    modelId: 'p5-04-synthetic',
    credential: { action: 'set', secret: 'synthetic-only-secret' },
    limits: { kind: 'LLM', inputBudgetTokens: 8192, outputBudgetTokens: 2048, timeoutMs: 5000 },
  });
  const verified = await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: saved.profileId, expectedGeneration: saved.generation });
  await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: verified.profileId, expectedGeneration: verified.generation });
  core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: verified.profileId,
      profileGeneration: verified.generation,
      modelRole: 'LLM',
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
      destinationFingerprint: verified.destinationFingerprint,
    }),
  });
  const submit = (evidenceSpanIds: readonly string[]) =>
    core.stack.cognition.submit({
      kind: 'DISTILL',
      channel: 'BROWSER',
      commandText: 'Extract my decision standard from these exact episodes.',
      callerIdempotencyKey: randomUUID(),
      agentRegistrationId: null,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds },
      useForEvolution: false,
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
    });
  const repeatedReceipt = submit(repeated.map((item) => item.evidenceSpanId));
  const repeatedClaim = core.stack.cognition.claimDue(Date.now(), 1)[0];
  if (repeatedClaim?.workId !== repeatedReceipt.operationId) throw new Error('same-Run proposal operation was not claimable');
  await core.stack.cognition.executeClaim(repeatedClaim, new AbortController().signal);
  expect(core.stack.cognition.inspectOperation(repeatedReceipt.operationId)?.artifacts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'PROPOSAL',
        projection: expect.objectContaining({ eligibility: 'INELIGIBLE', reason: 'PROVENANCE_GATE_INSUFFICIENT' }),
      }),
    ]),
  );
  const receipt = submit(feedback.map((item) => item.evidenceSpanId));
  const claim = core.stack.cognition.claimDue(Date.now(), 1)[0];
  if (claim?.workId !== receipt.operationId) throw new Error('the proposal operation was not claimable');
  await core.stack.cognition.executeClaim(claim, new AbortController().signal);
  const detail = core.stack.cognition.inspectOperation(receipt.operationId);
  expect(detail?.artifacts).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: 'PROPOSAL', projection: expect.objectContaining({ eligibility: 'ELIGIBLE' }) })]),
  );
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_proposals')).toEqual({ count: 2 });
  expect(core.stack.judgmentStandards.read(standard.cognitionId)?.revisionId).toBe(standard.revisionId);
  // Emulate a P5-02 admission receipt made before the Run-origin projection existed.
  core.stack.db.exec('DROP TRIGGER cg_judgment_standard_proposal_payload_immutable');
  core.stack.db.run(
    `UPDATE cg_judgment_standard_proposal_payloads
     SET decision_episode_count = 3, provenance_group_count = 2
     WHERE proposal_id IN (SELECT proposal_id FROM cg_proposals WHERE operation_id = ?)`,
    repeatedReceipt.operationId,
  );
  expect(core.stack.cognition.inspectOperation(repeatedReceipt.operationId)?.artifacts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'PROPOSAL',
        judgmentStandard: expect.objectContaining({ decisionEpisodeCount: 1, provenanceGroupCount: 1 }),
        projection: expect.objectContaining({ eligibility: 'INELIGIBLE', reason: 'PROVENANCE_GATE_INSUFFICIENT' }),
      }),
    ]),
  );
});
