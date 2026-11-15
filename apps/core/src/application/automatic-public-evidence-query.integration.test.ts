import { capabilityRuntimePlatformSupported } from '../adapters/capability-runtime/quickjs-runtime.js';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunningCore } from '../composition/root.js';
import type { PublicWebTransport } from '../adapters/external-search/public-web-transport.js';
import { SqliteCognitionEvidenceGapStore } from '../adapters/sqlite/cognition-evidence-gap-store.js';
import { SqliteCognitionExternalEvidencePlanStore } from '../adapters/sqlite/cognition-external-evidence-plan-store.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteJudgmentEvidenceSummaryStore } from '../adapters/sqlite/cognition-judgment-evidence-summary-store.js';
import { foldJudgmentEvidenceSummary } from '../modules/cognition/judgment-evidence-summary.js';
import { JudgmentStandardPayloadV1Schema } from '../modules/cognition/judgment-standard-contract.js';
import { AUTONOMY_RECOMMENDED_BUDGET } from '../modules/user-control/autonomy-envelope.js';
import { judgmentHttpPayload, startJudgmentHttpFixture } from '../test-support/judgment-http-fixture.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const searches: string[] = [];
  const transport: PublicWebTransport = {
    request: async (input) => {
      const usage = new URL(input.url).pathname === '/usage';
      if (!usage) searches.push((JSON.parse(input.body!.toString('utf8')) as { query: string }).query);
      return {
        outcome: 'RESPONSE',
        response: {
          url: input.url,
          peerAddress: '1.1.1.1',
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify(
              usage
                ? { key: { usage: 0, limit: 1000 }, account: { current_plan: 'Researcher', plan_usage: 0, plan_limit: 1000 } }
                : { results: [], usage: { credits: 1 } },
            ),
          ),
        },
      };
    },
  };
  const { core } = await startJudgmentHttpFixture(roots, cores, transport);
  await core.stack.stopBackgroundWork();
  core.stack.userControl.acknowledgeBookmark();
  core.stack.userControl.completeOnboarding('en');
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    automaticSearchEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
    expectedAutomaticSearchRevision: 0,
  });
  const { standard } = core.stack.judgmentStandards.create({
    commandId: randomUUID(),
    normativeText: 'maintenance history release cadence exit cost',
    payload: JudgmentStandardPayloadV1Schema.parse({
      ...judgmentHttpPayload,
      evidenceRequirements: [{ ...judgmentHttpPayload.evidenceRequirements[0], acceptableSourceKindIds: ['WEB'] }],
    }),
    temporalValidity: { kind: 'STANDING' },
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  });
  const refs = new SqliteCognitionRepository(core.stack.db, new ReadModelStore(core.stack.db)).listRevisionBasisRefs(standard.revisionId);
  const span = core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [refs[0]!.evidenceSpanId] }).spans[0]!;
  const profile = await core.stack.externalSearchProfile.save({
    expectedGeneration: 0,
    enabled: true,
    fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
    resultHostAllowlist: [],
    credentialSlots: [{ ordinal: 1, quotaPoolRef: 'default', credential: { action: 'set', secret: 'tvly-synthetic-public-envelope' } }],
  });
  await core.stack.externalSearchProfile.refreshAllowance(profile.generation, new AbortController().signal);
  const preconditions = core.stack.externalSearchAuthorization.preconditions();
  const authorization = core.stack.externalSearchAuthorization.approve({
    commandId: randomUUID(),
    approvalText: 'I allow the exact selected passage to supply public query terms.',
    scope: {
      allowedGapTargetKinds: ['STANDARD_REQUIREMENT'],
      queryPayloadClass: 'PUBLIC_ABSTRACTED_GAP_V1',
      allowRawUserTerms: false,
      publicInputPolicy: {
        allowAdmittedWeb: false,
        declaredPublicSpans: [{ sourceRevisionId: span.sourceRevisionId, evidenceSpanId: span.evidenceSpanId, quoteSha256: span.quoteSha256 }],
      },
      providerApiDestinationFingerprint: profile.destinationFingerprint,
      resultFetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      hostAllowlist: [],
      allowedMediaTypes: ['text/plain'],
      maxRepresentationBytes: 4096,
      retentionPolicy: { kind: 'METADATA_ONLY' },
      validUntilMs: null,
    },
    expectedAuthorizationGeneration: preconditions.authorizationGeneration,
    expectedP5Revision: preconditions.p5Revision,
    expectedAutomaticSearchRevision: preconditions.automaticSearchRevision,
    expectedProfileGeneration: preconditions.profileGeneration!,
    expectedDataPermissionGeneration: preconditions.dataPermissionGeneration,
    expectedDeletionGeneration: preconditions.deletionGeneration,
    expectedRestoreEpoch: preconditions.restoreEpoch,
  });
  const configure = (selected: boolean) => {
    const view = core.stack.autonomySetup.read();
    return core.stack.autonomySetup.configure({
      commandId: randomUUID(),
      expectedRevision: view.revision,
      expectedProgrammeRevision: view.programmeRevision,
      mode: 'BOUNDED_AUTO',
      envelope: {
        version: 'autonomy-envelope-v1',
        sourceScope: { kind: 'SOURCE_SET', sourceIds: [span.sourceId] },
        agentRegistrationIds: [],
        models: [],
        capabilityLearning: false,
        useQualifiedCapabilities: false,
        automaticActivation: false,
        publicSearchAuthorization: selected ? { authorizationId: authorization.authorizationId, generation: authorization.generation } : null,
        ...AUTONOMY_RECOMMENDED_BUDGET,
      },
    });
  };
  const gap = new SqliteCognitionEvidenceGapStore(core.stack.db).listOpenForJudgmentRevision(standard.revisionId)[0]!;
  const checkpointId = randomUUID();
  const nowMs = Date.now();
  core.stack.db.run(
    `INSERT INTO cg_judgment_evidence_checkpoints (
       checkpoint_id, kind, judgment_revision_id, target_gap_id, target_gap_generation,
       checkpoint_ordinal, distinct_situation_count, owner_fact_refs_json, result, created_at_ms
     ) VALUES (?, 'AUTOMATIC_SEARCH_CHECKPOINT', ?, ?, ?, 3, 3, '[]', 'PUBLIC_QUERY_APPROVAL_REQUIRED', ?)`,
    checkpointId,
    standard.revisionId,
    gap.gapId,
    gap.generation,
    nowMs,
  );
  new SqliteJudgmentEvidenceSummaryStore(core.stack.db).save(
    checkpointId,
    foldJudgmentEvidenceSummary({
      revisionId: standard.revisionId,
      ordinal: 3,
      standardPayloadDigest: 'a'.repeat(64),
      situations: [1, 2, 3].map((index) => ({
        situationEvidenceKey: `synthetic-situation-${index}`,
        deliveredAtMs: nowMs,
        fidelity: 'RENDER_CONFIRMED',
        ownerFactRefs: [`CONTEXT_RENDER:synthetic-${index}`],
      })),
      requirements: [{ ordinal: 0, gapId: gap.gapId, gapGeneration: gap.generation, gapState: 'OPEN', sourceCutDigest: gap.sourceCutDigest }],
      evidenceSpanIds: [span.evidenceSpanId],
      signals: [],
      failureRefs: [],
    }),
    nowMs,
  );
  return { core, searches, configure, gap, span, checkpointId, plans: new SqliteCognitionExternalEvidencePlanStore(core.stack.db) };
}

describe.runIf(capabilityRuntimePlatformSupported)('automatic public query through actual Core owners', () => {
  it('creates one protected plan and one SE operation from an explicitly chosen scope and sends once', async () => {
    const f = await fixture();
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM cg_external_evidence_query_plans')).toEqual({ n: 0 });
    f.configure(true);
    f.core.stack.externalSearchAuthorization.reconcilePublicQueries();
    const plan = f.plans.readInitialForGap(f.gap.gapId, f.gap.generation)!;
    expect(plan).toMatchObject({ acceptance: { mode: 'PUBLIC_ENVELOPE' }, publicQueryApprovalCommandId: null, planVersion: 2 });
    expect(f.plans.readProgress(f.gap.target.judgmentRevisionId, Date.now()).checkpoints[0]?.result).toBe('SEARCH_PLANNED');
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM se_external_search_operations')).toEqual({ n: 1 });
    await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(f.searches).toEqual([plan.rounds[0].publicQuestion]);
    expect(f.core.stack.db.get('SELECT send_intent_count FROM se_external_search_operations')).toEqual({ send_intent_count: 1 });
    f.core.stack.externalSearchAuthorization.reconcilePublicQueries();
    await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(f.searches).toHaveLength(1);
  });

  it('blocks an unsent query after public scope withdrawal and removes copied terms when its Source is deleted', async () => {
    const f = await fixture();
    f.configure(true);
    f.configure(false);
    await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(f.searches).toEqual([]);
    const plan = f.plans.readInitialForGap(f.gap.gapId, f.gap.generation)!;
    const successor = f.plans.ensureSuccessor({
      gap: f.gap,
      expectedCurrentPlanId: plan.planId,
      expectedCurrentPlanGeneration: 1,
      roundOneResultSetDigest: 'b'.repeat(64),
      reformulationReason: 'ZERO_QUALIFYING_READABLE_SOURCE',
      nowMs: Date.now(),
    });
    expect(successor.acceptance).toEqual(plan.acceptance);
    f.plans.invalidateForDeletedSource(f.span.sourceId, Date.now());
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM cg_external_evidence_query_plans')).toEqual({ n: 0 });
    expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(f.searches).toEqual([]);
  });
});
