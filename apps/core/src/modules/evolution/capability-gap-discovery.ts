import { createHash, randomUUID } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { ApplicabilityGuardFact } from '../action/applicability-guard-receipt.js';
import type { ProblemSourceRef } from '../cognition/problem-thread.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { CapabilityGap } from './capability-gap.js';

export interface CapabilityRevisionCursor {
  readonly problemSeq: number;
  readonly problemId: string;
  readonly actionSeq: number;
  readonly actionId: string;
}
export interface CapabilityEpisodeFact {
  readonly episodeId: string;
  readonly problemId: string;
  readonly executionId: string | null;
  readonly problemRevision: number;
  readonly executionRevision: number | null;
  readonly episodeRevision: number;
  readonly goal: ProblemSourceRef;
  readonly inputRefs: readonly ProblemSourceRef[];
  readonly associationRef: ProblemSourceRef | null;
  readonly guardResults: readonly ApplicabilityGuardFact[];
  readonly outcomeRef: ProblemSourceRef | null;
  readonly outcome: 'SATISFIED' | 'UNSATISFIED' | 'UNKNOWN';
  readonly state: string;
  readonly failureCode: string | null;
  readonly methodRevisionId: string | null;
  readonly evidenceGapId: string | null;
  readonly updatedAtMs: number;
}
interface DiscoveryRepository {
  capabilityRevisionCursor(programmeId: string): CapabilityRevisionCursor;
  capabilityRevisionChanges(
    userId: string,
    cursor: CapabilityRevisionCursor,
  ): {
    readonly cursor: CapabilityRevisionCursor;
    readonly changed: boolean;
    readonly more: boolean;
  };
  advanceCapabilityRevisionCursor(programmeId: string, previous: CapabilityRevisionCursor, next: CapabilityRevisionCursor): void;
  capabilityEpisodeFacts(userId: string, problemClass?: 'CHANGE_EXPLANATION_V1', runtimeFingerprint?: string): readonly CapabilityEpisodeFact[];
  automaticCapabilityGap(userId: string): CapabilityGap | null;
  capabilityGapInputCurrent(gap: CapabilityGap): boolean;
  activeCapabilityLibrary(userId: string): readonly { readonly revisionId: string }[];
  candidateCapabilityMethods(
    userId: string,
    input: unknown,
    triedRootDigests: readonly string[],
    current: (capabilityId: string, revisionId: string) => boolean,
  ): readonly string[];
  saveCapabilityGap(gap: CapabilityGap, expectedRevision: number): void;
}
type IndependentFact = CapabilityEpisodeFact & {
  readonly independenceKeys: readonly string[];
  readonly evidenceRefs: readonly ProblemSourceRef[];
  readonly diagnosticFailure: 'EVOLUTION_PERMISSION_REQUIRED' | 'DIAGNOSIS_CAPACITY_EXCEEDED' | null;
  readonly candidateMethods: readonly string[];
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const failure = (fact: IndependentFact) => fact.failureCode ?? (fact.outcome === 'UNSATISFIED' ? 'USER_UNSATISFIED' : null);

/** A bounded connected-component pass collapses transitive Source/session overlap. */
export function independentCapabilityFacts(facts: readonly IndependentFact[]): readonly IndependentFact[] {
  let groups: { facts: IndependentFact[]; keys: Set<string> }[] = [];
  for (const fact of facts) {
    const matches = groups.filter((group) => fact.independenceKeys.some((key) => group.keys.has(key)));
    groups = groups.filter((group) => !matches.includes(group));
    const members = [...matches.flatMap((group) => group.facts), fact];
    groups.push({ facts: members, keys: new Set(members.flatMap((item) => item.independenceKeys)) });
  }
  return groups.map((group) => ({
    ...group.facts.reduce((latest, fact) => (fact.updatedAtMs > latest.updatedAtMs ? fact : latest)),
    independenceKeys: [...group.keys].sort(),
    diagnosticFailure:
      group.keys.size > 64 ? 'DIAGNOSIS_CAPACITY_EXCEEDED' : (group.facts.find((fact) => fact.diagnosticFailure !== null)?.diagnosticFailure ?? null),
  }));
}

/** Original EV scan work consumes durable facts; notifications only wake that work. */
export class CapabilityGapDiscovery {
  constructor(
    private readonly dependencies: {
      repository: DiscoveryRepository;
      sourceEvidence: SourceEvidence;
      dataLifecycle: Pick<DataLifecycle, 'checkEligibility'>;
      nativeSessions: (sourceId: string) => readonly string[] | null;
      runtimeFingerprint: () => string;
      candidateCurrent: (input: unknown, capabilityId: string, revisionId: string) => boolean;
      userId: string;
    },
  ) {}

  private fact(programmeId: string, fact: CapabilityEpisodeFact): IndependentFact | null {
    const { sourceEvidence, dataLifecycle, userId, repository } = this.dependencies;
    const unique = [
      ...new Map(
        [
          fact.goal,
          ...fact.inputRefs,
          ...(fact.associationRef === null ? [] : [fact.associationRef]),
          ...(fact.outcomeRef === null ? [] : [fact.outcomeRef]),
        ].map((ref) => [ref.evidenceSpanId, ref]),
      ).values(),
    ];
    const roots = [...fact.inputRefs, fact.goal, ...(fact.associationRef === null ? [] : [fact.associationRef])].flatMap((ref) => [
      ref,
      ...sourceEvidence.capabilityOutputInputRefs(ref.sourceId),
    ]);
    const keys = new Set([`problem:${fact.problemId}`]);
    for (const ref of roots) {
      keys.add(`source:${hash(ref.sourceId)}`);
      for (const session of this.dependencies.nativeSessions(ref.sourceId) ?? []) keys.add(`session:${hash(session)}`);
    }
    const bounded = keys.size <= 64 && unique.length <= 24;
    // Exact source authority precedes body reads, including generated Source ancestors.
    const permitted = [...unique, ...roots].every(
      (ref) =>
        dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId,
          scope: exactDataUseScope({ operation: programmeId, source: ref.sourceId }),
        }).eligible,
    );
    let candidateMethods: readonly string[] = [];
    if (permitted && bounded) {
      const spans = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: unique.map((ref) => ref.evidenceSpanId) }).spans;
      const byId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
      if (
        unique.some((ref) => {
          const span = byId.get(ref.evidenceSpanId),
            source = sourceEvidence.readSourceRecord(ref.sourceId);
          return (
            span?.sourceId !== ref.sourceId ||
            span.sourceRevisionId !== ref.sourceRevisionId ||
            !span.eligibleForCognition ||
            source?.userId !== userId ||
            source.lifecycleState !== 'ACTIVE'
          );
        }) ||
        byId.get(fact.goal.evidenceSpanId)?.role !== 'USER' ||
        (fact.outcomeRef !== null && byId.get(fact.outcomeRef.evidenceSpanId)?.role !== 'USER') ||
        roots.some(
          (ref) =>
            sourceEvidence.readSourceRecord(ref.sourceId)?.lifecycleState !== 'ACTIVE' ||
            !sourceEvidence.isSourceRevisionAvailable(ref.sourceId, ref.sourceRevisionId),
        )
      )
        return null;
      const input = {
        evidence: fact.inputRefs.map((ref, index) => {
          const span = byId.get(ref.evidenceSpanId)!;
          return { alias: `e${index}`, role: span.role, quote: span.quote };
        }),
      };
      candidateMethods = repository.candidateCapabilityMethods(
        userId,
        input,
        fact.guardResults.map((result) => result.rootCandidateRevisionDigest),
        (capabilityId, revisionId) => this.dependencies.candidateCurrent(input, capabilityId, revisionId),
      );
    }
    return {
      ...fact,
      independenceKeys: [...keys].sort(),
      evidenceRefs: unique,
      candidateMethods,
      diagnosticFailure: !bounded ? 'DIAGNOSIS_CAPACITY_EXCEEDED' : !permitted ? 'EVOLUTION_PERMISSION_REQUIRED' : null,
    };
  }

  scan(programmeId: string, nowMs: number): boolean {
    const { repository, userId } = this.dependencies;
    const previousCursor = repository.capabilityRevisionCursor(programmeId);
    const changes = repository.capabilityRevisionChanges(userId, previousCursor);
    if (!changes.changed) return false;
    const independent = independentCapabilityFacts(
      repository
        .capabilityEpisodeFacts(userId, 'CHANGE_EXPLANATION_V1', this.dependencies.runtimeFingerprint())
        .map((fact) => this.fact(programmeId, fact))
        .filter((fact): fact is IndependentFact => fact !== null),
    );
    const failures = independent.filter((fact) => failure(fact) !== null);
    const recurrentCode = failures.find((fact) => failures.filter((other) => failure(other) === failure(fact)).length >= 2);
    const recurrent = recurrentCode === undefined ? [] : failures.filter((fact) => failure(fact) === failure(recurrentCode));
    let previous = repository.automaticCapabilityGap(userId);
    if (previous !== null && previous.candidateCount > 0 && ['READY', 'BLOCKED'].includes(previous.state) && !repository.capabilityGapInputCurrent(previous)) {
      const invalidated: CapabilityGap = {
        ...previous,
        revision: previous.revision + 1,
        state: 'INVALIDATED',
        nextStep: 'HOLD',
        updatedAtMs: nowMs,
        causes: [{ kind: 'UNCERTAIN', reasonCode: 'DIAGNOSIS_SUPPORT_CHANGED', evidenceRefs: [] }],
      };
      repository.saveCapabilityGap(invalidated, previous.revision);
      previous = invalidated;
    }
    if (independent.length >= 3 && recurrent.length >= 2) {
      const newFacts =
        previous === null ||
        independent.some(
          (fact) =>
            fact.updatedAtMs > previous.factCutAtMs &&
            previous.episodes.every((episode) => !episode.independenceKeys.some((key) => fact.independenceKeys.includes(key))),
        );
      if (previous === null || (newFacts && ['EXHAUSTED', 'BLOCKED', 'INVALIDATED'].includes(previous.state)) || previous.candidateCount === 0) {
        // Freeze three independent supporting episodes, including both recurrent failures.
        const support = [...recurrent.slice(0, 2), independent.find((fact) => !recurrent.slice(0, 2).includes(fact))!];
        const fault = support.find(
          (fact) =>
            fact.diagnosticFailure === 'EVOLUTION_PERMISSION_REQUIRED' ||
            (fact.failureCode !== null &&
              !['PROGRAM_ERROR', 'INVALID_OUTPUT', 'INVALID_PROGRAM', 'METHOD_NOT_APPLICABLE', 'METHOD_APPLICABILITY_UNKNOWN'].includes(fact.failureCode)),
        );
        const missing = support.find((fact) => fact.state === 'WAITING_OBSERVATION' || fact.evidenceGapId !== null);
        const unknown = support.find(
          (fact) => fact.failureCode === 'METHOD_APPLICABILITY_UNKNOWN' || fact.guardResults.some((result) => result.verdict === 'UNKNOWN'),
        );
        const unmet = support.filter((fact) => failure(fact) !== null);
        const commonMethod = unmet[0]!.candidateMethods.find((revisionId) => unmet.every((fact) => fact.candidateMethods.includes(revisionId)));
        const usable = commonMethod === undefined ? undefined : unmet[0];
        const capacity = support.some((fact) => fact.diagnosticFailure === 'DIAGNOSIS_CAPACITY_EXCEEDED');
        const nextStep = capacity
          ? 'HOLD'
          : fault !== undefined
            ? 'VERIFY_PERMISSION'
            : missing !== undefined
              ? 'REQUEST_EVIDENCE'
              : unknown !== undefined
                ? 'HOLD'
                : usable !== undefined
                  ? 'USE_CURRENT_METHOD'
                  : 'BUILD_METHOD';
        const causes: CapabilityGap['causes'] = [];
        if (capacity) causes.push({ kind: 'UNCERTAIN', reasonCode: 'DIAGNOSIS_CAPACITY_EXCEEDED', evidenceRefs: [] });
        if (fault !== undefined)
          causes.push({ kind: 'TOOL', reasonCode: fault.diagnosticFailure ?? fault.failureCode!, evidenceRefs: [...fault.evidenceRefs].slice(0, 20) });
        if (missing !== undefined)
          causes.push({ kind: 'OBSERVATION', reasonCode: 'INDEPENDENT_INPUT_REQUIRED', evidenceRefs: [...missing.evidenceRefs].slice(0, 20) });
        if (unknown !== undefined)
          causes.push({ kind: 'UNCERTAIN', reasonCode: 'METHOD_APPLICABILITY_UNKNOWN', evidenceRefs: [...unknown.evidenceRefs].slice(0, 20) });
        const excluded = support.find((fact) => fact.failureCode === 'METHOD_NOT_APPLICABLE');
        if (excluded !== undefined) causes.push({ kind: 'METHOD', reasonCode: 'METHOD_NOT_APPLICABLE', evidenceRefs: [...excluded.evidenceRefs].slice(0, 20) });
        if (usable !== undefined)
          causes.push({ kind: 'METHOD', reasonCode: 'CURRENT_METHOD_CANDIDATE_REQUIRES_INPUT_CHECK', evidenceRefs: [...usable.evidenceRefs].slice(0, 20) });
        if (causes.length === 0)
          causes.push({ kind: 'UNCERTAIN', reasonCode: 'REPEATED_EXPLICIT_TASK_INSUFFICIENCY', evidenceRefs: [...support[0]!.evidenceRefs].slice(0, 20) });
        let gap: CapabilityGap = {
          gapId: previous?.gapId ?? randomUUID(),
          programmeId,
          userId,
          problemClass: 'CHANGE_EXPLANATION_V1',
          revision: (previous?.revision ?? 0) + 1,
          generation: previous === null ? 1 : previous.generation + (previous.candidateCount > 0 ? 1 : 0),
          candidateCount: 0,
          state: nextStep === 'BUILD_METHOD' ? 'READY' : 'BLOCKED',
          trigger: 'EPISODE_FACTS',
          problemIds: support.map((fact) => fact.problemId),
          episodes: support.map((fact) => ({
            episodeId: fact.episodeId,
            problemId: fact.problemId,
            executionId: fact.executionId,
            problemRevision: fact.problemRevision,
            executionRevision: fact.executionRevision,
            episodeRevision: fact.episodeRevision,
            independenceGroup: hash(canonicalJsonScj1(fact.independenceKeys)),
            independenceKeys: [...fact.independenceKeys].slice(0, 64),
            outcome: fact.outcome,
            insufficiency: failure(fact),
            evidenceRefs: [...fact.evidenceRefs].slice(0, 24),
          })),
          causes,
          goalEvidenceRefs: support.map((fact) => fact.goal),
          currentMethodRevisionIds: repository.activeCapabilityLibrary(userId).map((item) => item.revisionId),
          existingEvidenceGapId: missing?.evidenceGapId ?? null,
          improvementCriterion: 'CHANGE_ANALYSIS_ORACLE_V1',
          priority: { goalLinked: true, impact: 'UNKNOWN', verifiable: nextStep === 'BUILD_METHOD', independentGroups: independent.length },
          nextStep,
          stopCondition: 'THREE_CANDIDATES_OR_NO_INDEPENDENT_BENEFIT',
          factCutAtMs: previous === null || previous.candidateCount > 0 ? nowMs : previous.factCutAtMs,
          createdAtMs: previous?.createdAtMs ?? nowMs,
          updatedAtMs: nowMs,
        };
        if (Buffer.byteLength(canonicalJsonScj1(gap)) > 32768)
          gap = {
            ...gap,
            state: 'BLOCKED',
            nextStep: 'HOLD',
            priority: { ...gap.priority, verifiable: false },
            causes: [{ kind: 'UNCERTAIN', reasonCode: 'DIAGNOSIS_CAPACITY_EXCEEDED', evidenceRefs: [] }],
            episodes: gap.episodes.map((episode) => ({
              ...episode,
              independenceKeys: episode.independenceKeys.slice(0, 3),
              evidenceRefs: episode.evidenceRefs.slice(0, 3),
            })),
          };
        const digest = (value: CapabilityGap) => canonicalJsonScj1({ ...value, revision: 0, updatedAtMs: 0 });
        if (previous === null || digest(previous) !== digest(gap)) repository.saveCapabilityGap(gap, previous?.revision ?? 0);
      }
    } else if (previous !== null && ['READY', 'BLOCKED'].includes(previous.state)) {
      repository.saveCapabilityGap(
        {
          ...previous,
          revision: previous.revision + 1,
          state: 'INVALIDATED',
          nextStep: 'HOLD',
          updatedAtMs: nowMs,
          causes: [{ kind: 'UNCERTAIN', reasonCode: 'DIAGNOSIS_SUPPORT_CHANGED', evidenceRefs: [] }],
        },
        previous.revision,
      );
    }
    repository.advanceCapabilityRevisionCursor(programmeId, previousCursor, changes.cursor);
    return changes.more;
  }
}
