import { createHash, randomUUID } from 'node:crypto';
import type { SqliteCognitionExternalEvidencePlanStore } from '../../adapters/sqlite/cognition-external-evidence-plan-store.js';
import type { SqliteSourceExternalSearchRepository } from '../../adapters/sqlite/source-external-search-repository.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { freezeModelInputPermissions, modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import type { ExternalEvidenceSearchOperation } from '../source-evidence/external-evidence-search.js';
import type { ExternalEvidenceExecutionCut } from '../source-evidence/external-evidence-work.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import { cognitionModelPermissionScope } from './cognition-model-permission.js';
import type { ExternalEvidenceRelevanceRequest } from './cognition-model-port.js';
import type { CognitionModelResolution } from './cognition-persistence-contract.js';
import { evidenceGapSourceCutDigest } from './evidence-gap-digest.js';
import { externalEvidenceCoverage } from './external-evidence-relevance.js';

interface ExactWebSpan {
  sourceId: string;
  sourceRevisionId: string;
  sourceGeneration: number;
  evidenceSpanId: string;
  bodyText: string;
}

/** Cognition's sole model call and current-cut fold for a searched gap. */
export class ExternalEvidenceRelevanceAssessor {
  constructor(
    private readonly dependencies: {
      plans: SqliteCognitionExternalEvidencePlanStore;
      searches: SqliteSourceExternalSearchRepository;
      sourceEvidence: SourceEvidence;
      dataLifecycle: DataLifecycle;
      modelResolver: () => Promise<CognitionModelResolution | null>;
      modelProfileCurrent: (profileId: string, generation: number) => boolean;
      userId: () => string;
      modelInputSourceAllowed?: (sourceId: string) => boolean;
      modelBasisRefs?: (gap: ExternalEvidenceExecutionCut['gap']) => readonly string[];
    },
  ) {}

  async assessRound(input: {
    operationId: string;
    roundOrdinal: 1 | 2;
    signal: AbortSignal;
    assertCurrent: (operation: ExternalEvidenceSearchOperation, nowMs: number) => ExternalEvidenceExecutionCut;
    assertAcceptedCutCurrent: (operation: ExternalEvidenceSearchOperation) => void;
  }) {
    const operation = this.dependencies.searches.read(input.operationId);
    if (operation === null || operation.roundCursor !== input.roundOrdinal) throw new Error('EXTERNAL_EVIDENCE_ASSESSMENT_STALE');
    const cut = input.assertCurrent(operation, Date.now());
    const resultRounds = new Map(this.dependencies.searches.listResults(input.operationId).map((result) => [result.resultId, result.roundOrdinal]));
    const roundSpans = this.dependencies.sourceEvidence.web
      .sourcesForOperation(input.operationId)
      .filter((receipt) => resultRounds.get(receipt.resultId) === input.roundOrdinal)
      .flatMap((receipt): ExactWebSpan[] => {
        const detail = this.dependencies.sourceEvidence.inspectSource(receipt.sourceId, { limit: 100 });
        if (
          detail === null ||
          detail.source.sourceGeneration !== receipt.sourceGeneration ||
          detail.latestRevision?.sourceRevisionId !== receipt.sourceRevisionId
        )
          throw new Error('EXTERNAL_EVIDENCE_SOURCE_CUT_STALE');
        return detail.spans
          .filter((span) => span.sourceRevisionId === receipt.sourceRevisionId && span.eligibleForCognition)
          .map((span) => ({
            sourceId: receipt.sourceId,
            sourceRevisionId: receipt.sourceRevisionId,
            sourceGeneration: receipt.sourceGeneration,
            evidenceSpanId: span.evidenceSpanId,
            bodyText: span.quote,
          }));
      });
    if (roundSpans.length > 25) throw new Error('EXTERNAL_EVIDENCE_SPAN_WINDOW_INVALID');
    if (roundSpans.length > 0 && this.dependencies.plans.relations.assessmentState(input.operationId, input.roundOrdinal) !== 'SUCCEEDED') {
      if (this.dependencies.plans.relations.assessmentState(input.operationId, input.roundOrdinal) !== null)
        return { state: 'PENDING' as const, reformulationReason: null };
      const resolved = await this.dependencies.modelResolver().catch(() => null);
      if (resolved?.adapter.reviewExternalEvidence === undefined || !this.dependencies.modelProfileCurrent(resolved.profileId, resolved.profileGeneration))
        return { state: 'PENDING' as const, reformulationReason: null };
      const scope = cognitionModelPermissionScope(resolved, 'EXTERNAL_EVIDENCE_RELEVANCE');
      const basis = this.dependencies.plans.relations.currentGapSourceCut(cut.gap, Date.now())[0];
      if (basis === undefined) return { state: 'PENDING' as const, reformulationReason: null };
      const refs = [
        ...new Set([basis.evidenceSpanId, ...(this.dependencies.modelBasisRefs?.(cut.gap) ?? []), ...roundSpans.map((span) => span.evidenceSpanId)]),
      ];
      const spans = this.dependencies.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: refs }).spans;
      if (spans.length !== refs.length || spans.some((span) => !span.eligibleForCognition)) return { state: 'PENDING' as const, reformulationReason: null };
      const sourceIds = [...new Set(spans.map((span) => span.sourceId))];
      const permissions = freezeModelInputPermissions(this.dependencies.dataLifecycle, this.dependencies.userId(), scope, sourceIds);
      if (permissions === null || sourceIds.some((sourceId) => this.dependencies.modelInputSourceAllowed?.(sourceId) === false))
        return { state: 'PENDING' as const, reformulationReason: null };
      const grant = permissions[0]!;
      const provenance = this.dependencies.sourceEvidence.evidenceProvenance(refs);
      const request: ExternalEvidenceRelevanceRequest = {
        requestId: randomUUID(),
        requirement: { role: cut.gap.requirement.role, description: cut.gap.requirement.description },
        spans: roundSpans.map((span) => ({ evidenceSpanId: span.evidenceSpanId, sourceRevisionId: span.sourceRevisionId, bodyText: span.bodyText })),
      };
      const inputDigest = createHash('sha256').update(canonicalJsonScj1(request), 'utf8').digest('hex');
      const sourceCutDigest = evidenceGapSourceCutDigest(this.dependencies.plans.relations.currentWebSourceCut(cut.gap.gapId, Date.now()));
      const currentSpanCut = () => {
        const latest = this.dependencies.searches.read(input.operationId);
        if (latest === null || latest.roundCursor !== input.roundOrdinal) throw new Error('EXTERNAL_EVIDENCE_ASSESSMENT_STALE');
        input.assertAcceptedCutCurrent(latest);
        if (
          this.dependencies.sourceEvidence.evidenceProvenance(refs).sourceCutDigest !== provenance.sourceCutDigest ||
          provenance.items.some((item) => this.dependencies.dataLifecycle.deletionBarrierFor('source', item.sourceId) !== null)
        )
          throw new Error('EXTERNAL_EVIDENCE_SOURCE_CUT_STALE');
        if (evidenceGapSourceCutDigest(this.dependencies.plans.relations.currentWebSourceCut(cut.gap.gapId, Date.now())) !== sourceCutDigest)
          throw new Error('EXTERNAL_EVIDENCE_SOURCE_CUT_STALE');
        const current = this.dependencies.sourceEvidence.evidenceProvenance(roundSpans.map((span) => span.evidenceSpanId)).items;
        if (
          current.length !== roundSpans.length ||
          current.some(
            (span, index) =>
              span.sourceId !== roundSpans[index]?.sourceId ||
              span.sourceGeneration !== roundSpans[index]?.sourceGeneration ||
              this.dependencies.dataLifecycle.deletionBarrierFor('source', span.sourceId) !== null,
          )
        )
          throw new Error('EXTERNAL_EVIDENCE_SOURCE_CUT_STALE');
      };
      let sent = false;
      try {
        const result = await resolved.adapter.reviewExternalEvidence(request, {
          deadlineMs: Date.now() + Math.min(resolved.timeoutMs, 25_000),
          signal: input.signal,
          attemptLimit: 1,
          repairLimit: 0,
          attempt: {
            beforeSend: () => {
              this.dependencies.plans.relations.beginAssessment({
                operationId: input.operationId,
                roundOrdinal: input.roundOrdinal,
                inputDigest,
                sourceCutDigest,
                permissionId: grant.permissionId,
                permissionGeneration: grant.permissionGeneration,
                inputPermissions: permissions.map(({ permissionId, permissionGeneration }) => ({ permissionId, permissionGeneration })),
                profileId: resolved.profileId,
                profileGeneration: resolved.profileGeneration,
                destinationFingerprint: resolved.destinationFingerprint,
                nowMs: Date.now(),
                validate: () => {
                  currentSpanCut();
                  if (
                    !this.dependencies.modelProfileCurrent(resolved.profileId, resolved.profileGeneration) ||
                    !modelInputPermissionsCurrent(this.dependencies.dataLifecycle, this.dependencies.userId(), permissions) ||
                    sourceIds.some((sourceId) => this.dependencies.modelInputSourceAllowed?.(sourceId) === false)
                  )
                    throw new Error('EXTERNAL_EVIDENCE_MODEL_PERMISSION_STALE');
                },
              });
              sent = true;
            },
            settle: (settlement) => this.dependencies.plans.relations.settleModelAttempt(input.operationId, input.roundOrdinal, settlement, Date.now()),
          },
        });
        if (!sent) throw new Error('EXTERNAL_EVIDENCE_MODEL_NOT_SENT');
        const byId = new Map(roundSpans.map((span) => [span.evidenceSpanId, span]));
        if (
          result.candidates.length !== byId.size ||
          new Set(result.candidates.map((candidate) => candidate.evidenceSpanId)).size !== byId.size ||
          result.candidates.some((candidate) => !byId.has(candidate.evidenceSpanId))
        )
          throw new Error('EXTERNAL_EVIDENCE_MODEL_REF_INVALID');
        this.dependencies.plans.relations.completeAssessment({
          operationId: input.operationId,
          roundOrdinal: input.roundOrdinal,
          inputDigest,
          sourceCutDigest,
          candidates: result.candidates.map((candidate) => {
            const span = byId.get(candidate.evidenceSpanId);
            if (span === undefined) throw new Error('EXTERNAL_EVIDENCE_MODEL_REF_INVALID');
            return { ...candidate, sourceId: span.sourceId, sourceRevisionId: span.sourceRevisionId, sourceGeneration: span.sourceGeneration };
          }),
          nowMs: Date.now(),
          validate: currentSpanCut,
        });
      } catch {
        if (sent) this.dependencies.plans.relations.markAssessmentUnknown(input.operationId, input.roundOrdinal, Date.now());
        return { state: 'PENDING' as const, reformulationReason: null };
      }
    }
    return this.coverage(input.operationId, cut.gap.gapId, cut.gap.requirement.minIndependentGroups, cut.gap.requirement.role);
  }

  coverage(operationId: string, gapId: string, minIndependentGroups: number, requirementRole: 'SUPPORT' | 'CHALLENGE' | 'MISSING_CONDITION') {
    const currentCut = this.dependencies.plans.relations.currentWebSourceCut(gapId, Date.now());
    const currentIds = new Set(currentCut.map((ref) => ref.evidenceSpanId));
    const stored = this.dependencies.plans.relations.relationCandidates(operationId).filter((candidate) => currentIds.has(candidate.evidenceSpanId));
    const bySpan = new Map(stored.map((candidate) => [candidate.evidenceSpanId, candidate]));
    if (currentCut.some((ref) => bySpan.get(ref.evidenceSpanId)?.sourceGeneration !== ref.sourceGeneration))
      return { state: 'PENDING' as const, reformulationReason: null };
    const provenance =
      stored.length === 0 ? [] : this.dependencies.sourceEvidence.evidenceProvenance(stored.map((candidate) => candidate.evidenceSpanId)).items;
    const groups = new Map(provenance.map((item) => [item.evidenceSpanId, item.provenanceGroupKey]));
    const candidates = stored.flatMap((candidate) => {
      const key = groups.get(candidate.evidenceSpanId);
      return key === null || key === undefined
        ? []
        : [
            {
              evidenceSpanId: candidate.evidenceSpanId,
              provenanceGroupKey: key,
              relation: candidate.relation,
              coverage: candidate.coverage,
            },
          ];
    });
    return externalEvidenceCoverage(minIndependentGroups, candidates, requirementRole);
  }
}
