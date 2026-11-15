import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it, vi } from 'vitest';
import { decisionSupportEnvelopeApprovalText } from '../src/application/decision-support-envelope-command.js';
import type { RunningCore } from '../src/composition/root.js';
import { interpretDecisionSituation } from '../src/modules/context/decision-situation.js';
import { selectDecisionSupport } from '../src/modules/context/decision-support-selection.js';
import { selectContextCandidates } from '../src/modules/context/worker/context-worker-selection.js';
import { exactDataUseScope } from '../src/modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../src/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../src/platform/platform-adapter.js';
import { freePort } from '../src/test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';
import { createJudgmentStandardCorpus } from './p5-judgment-corpus.js';

const STANDARD_COUNT = 1_000;
const HISTORICAL_REVISIONS = 3;
const WARMUPS = 3;
const SAMPLES = 30;
const roots: string[] = [];
const cores: RunningCore[] = [];
let executed = false;

afterAll(async () => {
  vi.restoreAllMocks();
  const failures: unknown[] = [];
  for (const core of cores.reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (!executed) failures.push(new Error('P5 judgment evidence performance denominator did not execute'));
  if (failures.length > 0) throw new AggregateError(failures, 'P5 judgment evidence performance cleanup failed');
});

function percentile(samples: readonly number[], part: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * part) - 1]!;
}

it('keeps the canonical top-40 selector inside the P5 standard corpus budget', async () => {
  executed = true;
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p5-performance-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const { startCore } = await import('../dist/composition/root.js');
  const { coreRuntimePlatformPolicyFor } = await import('../dist/composition/core-runtime-platform-policy.js');
  const core = (await startCore({
    runtimePlatformPolicy: coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform),
    dataDir,
    uiDir,
    platform: new FakePlatformAdapter(dataDir),
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  })) as unknown as RunningCore;
  cores.push(core);
  if (process.platform === 'darwin' || process.platform === 'win32') {
    expect(core.stack.db.pragmaValue('journal_mode')).toBe('wal');
    expect(core.stack.db.pragmaValue('synchronous')).toBe(2);
    expect(core.stack.db.pragmaValue('wal_autocheckpoint')).toBe(0);
  }
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    decisionSupportEnabled: true,
    proactiveReviewEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
    expectedDecisionSupportRevision: 0,
    expectedProactiveReviewRevision: 0,
  });
  core.stack.userControl.acknowledgeBookmark();
  core.stack.userControl.completeOnboarding('en');
  const deliveryScope = {
    maxCadence: 'NORMAL' as const,
    maxExpressionDepth: 'COMPACT' as const,
    allowAutoActivationWithinEnvelope: false,
    interventionBudgetRevisionRef: 1 as const,
  };
  core.stack.decisionSupportEnvelope.approve({
    commandId: randomUUID(),
    scope: deliveryScope,
    approvalText: decisionSupportEnvelopeApprovalText(deliveryScope),
    expectedGeneration: 0,
    expectedP5Revision: 1,
    expectedDecisionSupportRevision: 1,
  });
  const { revisions: currentRevisions, cognitions: currentCognitions } = createJudgmentStandardCorpus(core, STANDARD_COUNT, HISTORICAL_REVISIONS);
  expect(core.stack.db.get('SELECT count(*) AS count FROM cg_cognitions WHERE lifecycle_state = ?', 'ACTIVE')).toEqual({ count: STANDARD_COUNT });
  expect(core.stack.db.get('SELECT count(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: STANDARD_COUNT * (HISTORICAL_REVISIONS + 1) });
  expect(core.stack.db.get('SELECT count(*) AS count FROM cg_revision_evidence')).toEqual({ count: STANDARD_COUNT * (HISTORICAL_REVISIONS + 1) });
  expect(core.stack.db.get('SELECT count(*) AS count FROM cg_relations')).toEqual({ count: STANDARD_COUNT * HISTORICAL_REVISIONS });
  expect(
    core.stack.db.get<{ count: number }>(
      `SELECT count(*) AS count FROM (
         SELECT cognition.cognition_id
         FROM cg_cognitions AS cognition
         JOIN cg_revisions AS revision ON revision.cognition_id = cognition.cognition_id
         JOIN cg_revision_evidence AS basis ON basis.cognitive_revision_id = revision.cognitive_revision_id
         GROUP BY cognition.cognition_id HAVING count(*) >= 3
       )`,
    ),
  ).toEqual({ count: STANDARD_COUNT });
  expect(
    core.stack.db.get<{ count: number }>(
      `SELECT count(*) AS count FROM (
         SELECT cognition.cognition_id
         FROM cg_cognitions AS cognition
         JOIN cg_revisions AS revision ON revision.cognition_id = cognition.cognition_id
         JOIN cg_relations AS relation ON relation.from_revision_id = revision.cognitive_revision_id
         GROUP BY cognition.cognition_id HAVING count(*) >= 2
       )`,
    ),
  ).toEqual({ count: STANDARD_COUNT });
  expect(new Set(currentRevisions).size).toBe(STANDARD_COUNT);
  expect(
    core.stack.db.all<{ state: string; count: number }>(
      `SELECT gap.state, count(*) AS count FROM cg_evidence_gaps gap
     JOIN cg_cognitions cognition ON cognition.current_revision_id = gap.judgment_revision_id
     GROUP BY gap.state ORDER BY gap.state`,
    ),
  ).toEqual([
    { state: 'ADDRESSED', count: 200 },
    { state: 'CLOSED_UNRESOLVED', count: 200 },
    { state: 'INVALIDATED', count: 200 },
    { state: 'OPEN', count: 200 },
    { state: 'PARTIALLY_ADDRESSED', count: 200 },
  ]);
  const standards = currentCognitions.map((id) => core.stack.judgmentStandards.read(id));
  const projections = standards.map((standard) => standard?.projection);
  const fixtureDigest = createHash('sha256')
    .update(
      JSON.stringify(
        standards.map((standard) => ({
          normativeText: standard?.normativeText,
          payloadDigest: standard?.payloadDigest,
          maturity: standard?.projection.baseMaturity,
          contested: standard?.projection.contested,
          reviewDue: standard?.projection.reviewDue,
          gapStates: standard?.gaps.map(({ state }) => state),
        })),
      ),
    )
    .digest('hex');
  expect(projections.filter((projection) => projection?.baseMaturity === 'TENTATIVE')).toHaveLength(200);
  expect(projections.filter((projection) => projection?.contested)).toHaveLength(200);
  expect(projections.filter((projection) => projection?.reviewDue)).toHaveLength(200);
  expect(core.stack.db.get('SELECT count(*) AS count FROM cg_judgment_signals')).toEqual({ count: 500 });
  for (const [index, judgmentRevisionId] of currentRevisions.slice(0, 500).entries()) {
    const sourceId = randomUUID();
    const commandId = randomUUID();
    const userId = core.stack.userControl.getState().userId;
    core.stack.sourceEvidence.transact(() => {
      const grant = core.stack.dataLifecycle.grantUse({
        useKind: 'USER_COMMAND_CAPTURE',
        userId,
        scope: exactDataUseScope({ source: sourceId, operation: commandId }),
      });
      const accepted = core.stack.sourceEvidence.runFeedback.record({
        sourceId,
        userId,
        commandId,
        permissionGeneration: grant.generation,
        text: `Review this standard's applicability for synthetic task ${index}; the task conditions changed.`,
      });
      const opportunity = core.stack.judgmentReviews.observeMaterialChallenge({ judgmentRevisionId, evidenceSpanId: accepted.record.evidenceSpanId });
      expect(opportunity?.target).toEqual({ kind: 'JUDGMENT_REVISION', judgmentRevisionId });
    });
  }
  expect(core.stack.judgmentReviews.list()).toHaveLength(500);
  expect(core.stack.db.get("SELECT count(*) AS count FROM ar_run_coordination_records WHERE state = 'ENDED'")).toEqual({ count: 250 });
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('isolated Codex registration missing');
  const grant = core.stack.dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  const lexicalWork = core.stack.ownerWorkRegistry.participantsForLane('MAINTENANCE').find(({ participantId }) => participantId === 'cognition-lexical-index');
  if (lexicalWork === undefined) throw new Error('P5 canonical lexical work participant missing');
  const originalClaimDue = lexicalWork.claimDue.bind(lexicalWork);
  const originalExecuteClaim = lexicalWork.executeClaim.bind(lexicalWork);
  const claimedAtByToken = new Map<string, number>();
  const claimToStartSamples: number[] = [];
  let observedClaims = 0;
  const claimSpy = vi.spyOn(lexicalWork, 'claimDue').mockImplementation((nowMs, limit) => {
    const claims = originalClaimDue(nowMs, limit);
    const claimedAt = performance.now();
    for (const claim of claims) claimedAtByToken.set(claim.claimToken, claimedAt);
    return claims;
  });
  const executeSpy = vi.spyOn(lexicalWork, 'executeClaim').mockImplementation((claim, signal) => {
    const claimedAt = claimedAtByToken.get(claim.claimToken);
    if (claimedAt === undefined) throw new Error('P5 lexical work started without a durable claim');
    claimedAtByToken.delete(claim.claimToken);
    if (observedClaims >= WARMUPS && observedClaims < WARMUPS + SAMPLES) claimToStartSamples.push(performance.now() - claimedAt);
    observedClaims += 1;
    return originalExecuteClaim(claim, signal);
  });
  try {
    await vi.waitFor(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        expect(core.stack.db.get("SELECT count(*) AS count FROM app_cognition_fts_work_receipts WHERE status <> 'done'")).toEqual({ count: 0 });
      },
      { timeout: 30_000 },
    );
  } finally {
    claimSpy.mockRestore();
    executeSpy.mockRestore();
  }
  expect(claimToStartSamples).toHaveLength(SAMPLES);
  const claimToStartP95 = percentile(claimToStartSamples, 0.95);
  const claimToStartP99 = percentile(claimToStartSamples, 0.99);
  const claimToStartMetrics = { warmups: WARMUPS, samples: SAMPLES, sampleMs: claimToStartSamples, p95: claimToStartP95, p99: claimToStartP99 };
  console.info(`P5 durable lexical claim-to-start: ${JSON.stringify(claimToStartMetrics)}`);
  expect(claimToStartP95).toBeLessThanOrEqual(250);
  expect(claimToStartP99).toBeLessThanOrEqual(1_000);
  const snapshotDir = join(root, 'context-rss-snapshot');
  mkdirSync(snapshotDir);
  const snapshotPath = join(snapshotDir, 'sapilume.db');
  await core.stack.db.backup(snapshotPath);
  const samples: number[] = [];
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const started = performance.now();
    const selected = selectContextCandidates(core.stack.db, {
      kind: 'SELECT',
      consumer: 'CONTEXT',
      requestId: `p5-performance-query-${index}`,
      generation: 1,
      userId: core.stack.userControl.getState().userId,
      agentRegistrationId: connection.agentRegistrationId,
      contextPermissionGeneration: grant.generation,
      terms: ['production', 'dependency', 'maintenance'],
      evaluatedAtMs: Date.now(),
      limit: 40,
      vectorQuery: null,
      vectorState: 'DISABLED_POLICY',
    });
    const elapsedMs = performance.now() - started;
    expect(selected.outcome).toBe('READY');
    if (selected.outcome === 'READY') expect(selected.candidateRefs.length).toBeGreaterThan(0);
    if (index >= WARMUPS) samples.push(elapsedMs);
  }
  const p95 = percentile(samples, 0.95);
  const p99 = percentile(samples, 0.99);
  const queryMetrics = {
    standards: STANDARD_COUNT,
    historicalRevisions: HISTORICAL_REVISIONS,
    fixtureDigest,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    warmups: WARMUPS,
    samples: SAMPLES,
    sampleMs: samples,
    p95,
    p99,
  };
  console.info(`P5 canonical top-40: ${JSON.stringify(queryMetrics)}`);
  expect(p95).toBeLessThanOrEqual(40);
  expect(p99).toBeLessThanOrEqual(100);

  const taskText = 'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.';
  const situation = interpretDecisionSituation(taskText);
  expect(situation.gateResult).toBe('ELIGIBLE_EXPLICIT');
  const selected = selectContextCandidates(core.stack.db, {
    kind: 'SELECT',
    consumer: 'CONTEXT',
    requestId: 'p5-performance-rerank-source',
    generation: 1,
    userId: core.stack.userControl.getState().userId,
    agentRegistrationId: connection.agentRegistrationId,
    contextPermissionGeneration: grant.generation,
    terms: ['production', 'dependency', 'maintenance'],
    evaluatedAtMs: Date.now(),
    limit: 40,
    vectorQuery: null,
    vectorState: 'DISABLED_POLICY',
  });
  if (selected.outcome !== 'READY') throw new Error(`P5 current candidate selection failed: ${selected.outcome}`);
  expect(
    selected.candidateRefs.some(({ cognitionId }) =>
      core.stack.judgmentStandards.read(cognitionId)?.gaps.some(({ state }) => state === 'OPEN' || state === 'PARTIALLY_ADDRESSED'),
    ),
  ).toBe(true);
  const compositionSamples: number[] = [];
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const started = performance.now();
    const standards = selected.candidateRefs.flatMap(({ cognitionId, revisionId }) => {
      const view = core.stack.judgmentStandards.read(cognitionId);
      return view?.revisionId === revisionId ? [view] : [];
    });
    const relations = standards.flatMap(({ revisionId }) =>
      core.stack.judgmentStandards.currentCounterexamples(revisionId).map((signal) => ({
        kind: 'CHALLENGE' as const,
        targetRevisionId: revisionId,
        signalId: signal.signalId,
        evidenceSpanId: signal.evidenceSpanId,
        sourceId: signal.sourceId,
        sourceRevisionId: signal.sourceRevisionId,
        requirementOrdinal: null,
      })),
    );
    const support = selectDecisionSupport({
      taskText,
      situation,
      standards,
      relations,
      maxChars: 4096,
      generatedAtMs: Date.now(),
      cadence: 'NORMAL',
      expressionDepth: 'COMPACT',
    });
    const elapsedMs = performance.now() - started;
    expect(support.reason).toBe('INCLUDED');
    expect(support.block?.standards.length).toBeGreaterThan(0);
    if (index >= WARMUPS) compositionSamples.push(elapsedMs);
  }
  const compositionP95 = percentile(compositionSamples, 0.95);
  const compositionP99 = percentile(compositionSamples, 0.99);
  const compositionMetrics = { warmups: WARMUPS, samples: SAMPLES, sampleMs: compositionSamples, p95: compositionP95, p99: compositionP99 };
  console.info(`P5 canonical shortlist and block: ${JSON.stringify(compositionMetrics)}`);
  expect(compositionP95).toBeLessThanOrEqual(100);
  expect(compositionP99).toBeLessThanOrEqual(250);

  let presentedAtMs = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => presentedAtMs);
  const contextSamples: number[] = [];
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    if (index > 0) presentedAtMs += 8 * 86_400_000;
    const turnId = randomUUID();
    const started = performance.now();
    const result = await core.stack.agentRuntime.requestContextForRun(
      {
        turnId,
        nativeTurnId: turnId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'p5-performance',
        agentSessionGeneration: 1,
        nativeSessionId: `p5-performance-${index}`,
        userId: core.stack.userControl.getState().userId,
        contextPermissionGeneration: grant.generation,
        deletionGenerationObserved: core.stack.dataLifecycle.ownerGenerations().deletionGeneration,
        conversationCaptureGeneration: 0,
        taskText,
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    const elapsedMs = performance.now() - started;
    if ('transient' in result) throw new Error(`P5 Context returned a transient response: ${JSON.stringify(result)}`);
    const pack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', result.record.runId);
    if (pack === undefined) throw new Error('P5 Context did not persist a Pack');
    const explanation = core.stack.context.explain({ packId: pack.pack_id });
    expect(result.delivery.outcome, JSON.stringify(explanation?.decisionSupport)).toBe('PREPARED');
    expect(explanation?.decisionSupport?.frame.reason).toBe('INCLUDED');
    expect(explanation?.decisionSupport?.frame.standards.length).toBeGreaterThan(0);
    expect(explanation?.decisionSupport?.block).not.toBeNull();
    if (index >= WARMUPS) contextSamples.push(elapsedMs);
  }
  const contextP95 = percentile(contextSamples, 0.95);
  const contextP99 = percentile(contextSamples, 0.99);
  const contextMetrics = {
    warmups: WARMUPS,
    samples: SAMPLES,
    presentationSpacingDays: 8,
    sampleMs: contextSamples,
    p95: contextP95,
    p99: contextP99,
    rssBytes: process.memoryUsage().rss,
  };
  console.info(`P5 full Context request: ${JSON.stringify(contextMetrics)}`);
  expect(contextP95).toBeLessThanOrEqual(1500);
  expect(contextP99).toBeLessThanOrEqual(1500);

  const usagesBefore = core.stack.db.get<{ count: number }>('SELECT count(*) AS count FROM ar_context_delivery_results')?.count ?? 0;
  const handoffsBefore =
    core.stack.db.get<{ count: number }>('SELECT count(*) AS count FROM ar_context_delivery_results WHERE handoff_success_at_ms IS NOT NULL')?.count ?? 0;
  let included = 0;
  let rendered = 0;
  for (let day = 0; day < 30; day += 1) {
    presentedAtMs += 86_400_000;
    const turnId = randomUUID();
    const nativeSessionId = randomUUID();
    const result = await core.stack.agentRuntime.requestContextForRun(
      {
        turnId,
        nativeTurnId: turnId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'p5-performance',
        agentSessionGeneration: 1,
        nativeSessionId,
        userId: core.stack.userControl.getState().userId,
        contextPermissionGeneration: grant.generation,
        deletionGenerationObserved: core.stack.dataLifecycle.ownerGenerations().deletionGeneration,
        conversationCaptureGeneration: 0,
        taskText: `${taskText} Day ${day} independent decision.`,
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    if ('transient' in result || !['PREPARED', 'EMPTY'].includes(result.delivery.outcome))
      throw new Error(`P5 daily Context did not settle honestly: ${JSON.stringify(result)}`);
    if (result.delivery.outcome === 'EMPTY') continue;
    const pack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', result.record.runId);
    if (pack === undefined) throw new Error('P5 daily Context Pack missing');
    expect(
      core.stack.agentRuntime.reportContextHandoff({
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'p5-performance',
        nativeSessionId,
        nativeTurnId: turnId,
        runId: result.record.runId,
        exposureId: result.delivery.exposureId,
        reportId: randomUUID(),
        handoff: 'REPORTED',
        observedAtMs: presentedAtMs,
      }).outcome,
    ).toBe('RECORDED');
    const support = core.stack.context.explain({ packId: pack.pack_id })?.decisionSupport;
    if (support?.frame.reason !== 'INCLUDED' || support.block === null) continue;
    included += 1;
    if (included % 2 === 0) {
      expect(core.stack.context.recordDecisionRender({ packId: pack.pack_id, blockId: support.block.blockId, rendererGeneration: 1 })).toBe('RECORDED');
      rendered += 1;
    }
  }
  const usagesAfter = core.stack.db.get<{ count: number }>('SELECT count(*) AS count FROM ar_context_delivery_results')?.count ?? 0;
  const handoffsAfter =
    core.stack.db.get<{ count: number }>('SELECT count(*) AS count FROM ar_context_delivery_results WHERE handoff_success_at_ms IS NOT NULL')?.count ?? 0;
  expect(usagesAfter - usagesBefore).toBe(30);
  expect(handoffsAfter - handoffsBefore).toBe(included);
  expect(included).toBeGreaterThanOrEqual(2);
  expect(included).toBeLessThanOrEqual(5);
  expect(rendered).toBeGreaterThan(0);
  console.info(
    `P5 thirty-day delivery: ${JSON.stringify({ days: 30, usages: usagesAfter - usagesBefore, handoffs: handoffsAfter - handoffsBefore, included, rendered })}`,
  );
  vi.restoreAllMocks();
  const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const probe = fileURLToPath(new URL('../../../scripts/p5-core-rss-probe.mjs', import.meta.url));
  const stableRss = (mode: 'enabled' | 'disabled') => {
    const output = execFileSync(process.execPath, [probe, mode, snapshotPath], { cwd: projectRoot, encoding: 'utf8', timeout: 120_000 });
    const receipt = output.match(/P5 Core stable RSS: (\{[^\n]+\})/u)?.[1];
    if (receipt === undefined) throw new Error(`P5 ${mode} Core RSS receipt missing: ${output}`);
    return JSON.parse(receipt) as {
      readonly mode: string;
      readonly included: number;
      readonly samples: number;
      readonly ordinaryOutcomes: { readonly PREPARED: number; readonly EMPTY: number };
      readonly contextSamplesMs: readonly number[];
      readonly contextP95Ms: number;
      readonly contextP99Ms: number;
      readonly p95Bytes: number;
      readonly dbBytes: number;
    };
  };
  const disabledRss = stableRss('disabled');
  const enabledRss = stableRss('enabled');
  expect(disabledRss.samples).toBe(SAMPLES);
  expect(enabledRss.samples).toBe(SAMPLES);
  expect(disabledRss.included).toBe(0);
  expect(enabledRss.included).toBeGreaterThan(0);
  expect(disabledRss.contextSamplesMs).toHaveLength(300);
  expect(enabledRss.contextSamplesMs).toHaveLength(300);
  expect(disabledRss.ordinaryOutcomes).toEqual({ PREPARED: 0, EMPTY: 303 });
  expect(enabledRss.ordinaryOutcomes).toEqual(disabledRss.ordinaryOutcomes);
  const ordinaryContext = {
    disabled: { p95: disabledRss.contextP95Ms, p99: disabledRss.contextP99Ms },
    enabled: { p95: enabledRss.contextP95Ms, p99: enabledRss.contextP99Ms },
    p95BudgetMs: process.platform === 'win32' ? Math.max(disabledRss.contextP95Ms * 1.1, disabledRss.contextP95Ms + 5) : disabledRss.contextP95Ms * 1.1,
  };
  console.info(`P5 isolated ordinary Context: ${JSON.stringify(ordinaryContext)}`);
  const rssDeltaBytes = enabledRss.p95Bytes - disabledRss.p95Bytes;
  console.info(`P5 isolated Context Core RSS: ${JSON.stringify({ disabledRss, enabledRss, rssDeltaBytes })}`);
  expect(enabledRss.contextP95Ms).toBeLessThanOrEqual(ordinaryContext.p95BudgetMs);
  expect(enabledRss.contextP99Ms).toBeLessThanOrEqual(disabledRss.contextP99Ms * 1.1);
  expect(rssDeltaBytes).toBeLessThanOrEqual(96 * 1024 * 1024);
  expect(enabledRss.dbBytes).toBeLessThanOrEqual(disabledRss.dbBytes * 1.1);
}, 1_800_000);
