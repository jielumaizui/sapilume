import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { createSourceEvidencePersistenceComposition } from '../composition/source-evidence-persistence-composition.js';
import { ExternalEvidenceQueryPlanSchema } from '../modules/cognition/external-evidence-query-plan.js';
import { externalEvidencePlanDigest, externalEvidenceQueryDigest } from '../modules/cognition/external-evidence-query-plan-digest.js';
import type { EvidenceGapRecord } from '../modules/cognition/evidence-gap-contract.js';
import { ExternalSearchAuthorizationSchema } from '../modules/data-lifecycle/external-search-authorization.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { AUTONOMY_RECOMMENDED_BUDGET } from '../modules/user-control/autonomy-envelope.js';
import { AutonomyPolicy } from '../modules/user-control/autonomy-policy.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../test-support/global-schema-test-support.js';
import { assertPublicSpanDeclarations, PublicEvidenceQueryPolicy } from './public-evidence-query-policy.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
const digest = 'a'.repeat(64);
const gap = { target: { judgmentRevisionId: 'judgment-1' } } as EvidenceGapRecord;

function fixture() {
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  runMigrations(db, defaultMigrationsDir);
  db.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  const persistence = createSourceEvidencePersistenceComposition(db, new ReadModelStore(db));
  const sourceEvidence = new SourceEvidence(persistence.repository, { deletionBarrierFor: () => null });
  const source = (text: string) => {
    const id = randomUUID();
    const saved = sourceEvidence.runFeedback.record({
      sourceId: id,
      userId: 'user-1',
      commandId: id,
      externalSearchApprovalId: id,
      text,
      permissionGeneration: 1,
      fingerprint: digest,
    });
    const span = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [saved.record.evidenceSpanId] }).spans[0]!;
    return { sourceId: id, evidenceSpanId: span.evidenceSpanId, sourceRevisionId: span.sourceRevisionId, quoteSha256: span.quoteSha256 };
  };
  const publicSpan = source('maintenance history release cadence exit cost');
  const privateSpan = source('Private company secret project Cedar');
  const authorization = ExternalSearchAuthorizationSchema.parse({
    authorizationId: randomUUID(),
    userId: 'user-1',
    generation: 1,
    state: 'ACTIVE',
    scope: {
      allowedGapTargetKinds: ['STANDARD_REQUIREMENT'],
      queryPayloadClass: 'PUBLIC_ABSTRACTED_GAP_V1',
      allowRawUserTerms: false,
      publicInputPolicy: {
        allowAdmittedWeb: true,
        declaredPublicSpans: [
          { evidenceSpanId: publicSpan.evidenceSpanId, sourceRevisionId: publicSpan.sourceRevisionId, quoteSha256: publicSpan.quoteSha256 },
        ],
      },
      providerApiDestinationFingerprint: `sha256:${digest}`,
      resultFetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      hostAllowlist: [],
      allowedMediaTypes: ['text/plain'],
      maxRepresentationBytes: 4096,
      retentionPolicy: { kind: 'METADATA_ONLY' },
      validUntilMs: null,
    },
    scopeDigest: digest,
    searchPermissionId: randomUUID(),
    fetchPermissionId: randomUUID(),
    approvalEvidenceSpanId: publicSpan.evidenceSpanId,
    approvalCommandId: randomUUID(),
    profileId: randomUUID(),
    profileGeneration: 1,
    dataPermissionGeneration: 1,
    deletionGeneration: 0,
    restoreEpoch: 0,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
    revokedAtMs: null,
  });
  const autonomy = new AutonomyPolicy(new SqliteConfigurationRepository(db));
  const configure = (selected = true) => {
    autonomy.configure({
      mode: 'BOUNDED_AUTO',
      expectedRevision: autonomy.readEffective().revision,
      envelope: {
        version: 'autonomy-envelope-v1',
        sourceScope: { kind: 'SOURCE_SET', sourceIds: [publicSpan.sourceId, privateSpan.sourceId] },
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
  let refs = [publicSpan];
  const policy = new PublicEvidenceQueryPolicy({ sourceEvidence, autonomy, authorization: () => authorization, basisRefs: () => refs });
  const plan = () => {
    const query = policy.create(gap);
    if (query === null) throw new Error('expected an accepted public query');
    const payload = {
      planId: randomUUID(),
      planGeneration: 1,
      parentPlanRef: null,
      gapId: randomUUID(),
      gapGeneration: 1,
      causalRootRef: 'judgment-1',
      autoSearchDepth: 0,
      checkpointId: randomUUID(),
      checkpointOrdinal: 3,
      rollingSummaryRef: randomUUID(),
      rollingSummaryDigest: digest,
      publicQueryApprovalCommandId: null,
      requiredSourceKindIds: ['WEB'],
      excludedSensitiveTerms: [],
      freshnessRequirement: 'CURRENT_PUBLIC_EVIDENCE',
      maxFetches: 5,
      maxProviderSendIntents: 2,
      planVersion: 2,
      acceptance: query.acceptance,
      deleteGeneration: 0,
      retentionClass: 'LOCAL_PROTECTED_QUERY',
      createdAtMs: Date.now(),
      rounds: [
        {
          ordinal: 1,
          publicQuestion: query.publicQuestion,
          maxResults: 5,
          queryDigest: externalEvidenceQueryDigest(query.publicQuestion),
          prerequisiteRoundRef: null,
          reformulationReason: null,
        },
      ],
    };
    return ExternalEvidenceQueryPlanSchema.parse({ ...payload, canonicalDigest: externalEvidencePlanDigest(payload) });
  };
  return {
    db,
    source,
    sourceEvidence,
    publicSpan,
    privateSpan,
    authorization,
    autonomy,
    configure,
    policy,
    plan,
    setRefs: (next: typeof refs) => {
      refs = next;
    },
  };
}

describe('exact public terms on real SE quotes and the original UC choice', () => {
  it('retains the exact digest of an immutable historical v1 query snapshot', () => {
    const f = fixture();
    f.configure();
    const { canonicalDigest: _digest, acceptance: _acceptance, ...initial } = f.plan();
    const payload = { ...initial, planVersion: 1, publicQueryApprovalCommandId: randomUUID() };
    const originalDigest = createHash('sha256').update(canonicalJsonScj1(payload)).digest('hex');
    expect(externalEvidencePlanDigest(payload)).toBe(originalDigest);
    const read = ExternalEvidenceQueryPlanSchema.parse({ ...payload, canonicalDigest: originalDigest });
    expect(read).not.toHaveProperty('acceptance');
  });

  it('keeps an oversized public basis local within the original protected query budget', () => {
    const f = fixture();
    f.configure();
    const refs = Array.from({ length: 24 }, () => f.source('public maintenance release history'));
    f.setRefs(refs);
    f.authorization.scope.publicInputPolicy!.declaredPublicSpans = refs.map(({ evidenceSpanId, sourceRevisionId, quoteSha256 }) => ({
      evidenceSpanId,
      sourceRevisionId,
      quoteSha256,
    }));
    const current = f.autonomy.readEffective();
    f.autonomy.configure({
      mode: current.mode,
      expectedRevision: current.revision,
      envelope: { ...current.envelope!, sourceScope: { kind: 'ALL_CURRENT_AND_FUTURE' } },
    });
    assertPublicSpanDeclarations(f.sourceEvidence, f.authorization.scope.publicInputPolicy!.declaredPublicSpans);
    expect(f.policy.create(gap)).toBeNull();
    expect(f.db.get('SELECT COUNT(*) AS n FROM se_external_search_operations')).toEqual({ n: 0 });
  });

  it('requires an explicit envelope and rechecks every copied character', () => {
    const f = fixture();
    expect(f.policy.create(gap)).toBeNull();
    f.configure();
    const plan = f.plan();
    expect(plan.rounds[0].publicQuestion).toBe('maintenance history release cadence exit cost');
    expect(plan.acceptance).toMatchObject({ mode: 'PUBLIC_ENVELOPE', basis: [expect.objectContaining({ evidenceSpanId: f.publicSpan.evidenceSpanId })] });
    expect(f.policy.current(plan, gap)).toBe(true);
    if (plan.acceptance?.mode !== 'PUBLIC_ENVELOPE') throw new Error('missing public proof');
    plan.acceptance.terms[0]!.text = 'private';
    expect(f.policy.current(plan, gap)).toBe(false);
    expect(() => ExternalEvidenceQueryPlanSchema.parse(plan)).toThrow();
  });

  it('rejects a mixed basis even when all selected query terms look public', () => {
    const f = fixture();
    f.configure();
    const plan = f.plan();
    f.setRefs([f.publicSpan, f.privateSpan]);
    expect(f.policy.create(gap)).toBeNull();
    expect(f.policy.current(plan, gap)).toBe(false);
    expect(f.db.get('SELECT COUNT(*) AS n FROM se_external_search_operations')).toEqual({ n: 0 });
  });

  it('honors authorization renewal, user withdrawal and Source deletion', () => {
    const f = fixture();
    f.configure();
    const plan = f.plan();
    f.authorization.generation += 1;
    expect(f.policy.current(plan, gap)).toBe(false);
    f.authorization.generation -= 1;
    f.configure(false);
    expect(f.policy.current(plan, gap)).toBe(false);
    f.configure();
    f.db.run("UPDATE se_sources SET lifecycle_state = 'DELETE_PENDING' WHERE source_id = ?", f.publicSpan.sourceId);
    expect(f.policy.create(gap)).toBeNull();
    expect(f.policy.current(plan, gap)).toBe(false);
  });

  it('binds each user declaration to an immutable quote and revision', () => {
    const f = fixture();
    expect(() => assertPublicSpanDeclarations(f.sourceEvidence, [f.publicSpan])).not.toThrow();
    expect(() => assertPublicSpanDeclarations(f.sourceEvidence, [{ ...f.publicSpan, quoteSha256: 'f'.repeat(64) }])).toThrow('PUBLIC_SEARCH_DECLARATION_STALE');
    expect(() => assertPublicSpanDeclarations(f.sourceEvidence, [{ ...f.publicSpan, sourceRevisionId: randomUUID() }])).toThrow(
      'PUBLIC_SEARCH_DECLARATION_STALE',
    );
  });
});
