import { randomInt, randomUUID } from 'node:crypto';
import type { ProblemSourceRef } from '../cognition/problem-thread.js';
import type { CapabilityBuildSnapshot } from './capability-build-model.js';
import {
  CAPABILITY_DETERMINISTIC_MAX_MODEL_CALLS,
  CAPABILITY_EVALUATION_MAX_MODEL_CALLS,
  CAPABILITY_PROTOCOL_PROMPT_VERSION,
  CAPABILITY_SELECTOR_VERSION,
  type CapabilityCase,
  type CapabilityProtocol,
  CapabilityProtocolSchema,
} from './capability-evaluation-protocol.js';
import { type CapabilityGap, CapabilityGapSchema } from './capability-gap.js';
import { generateChangeAnalysisCases } from './change-analysis-cases.js';

interface EvaluationRepository {
  learningMethodProtocol(id: string): { effectEnvelope: CapabilityProtocol['effectEnvelope'] } | null;
  capabilitySchemaVersion(): number;
  capabilityCaseGroupSeen(datasetId: string, rootGroupId: string): boolean;
  capabilityIdentityForClass(programmeId: string, problemClass: string): string | null;
  saveCapabilityGap(gap: CapabilityGap, expectedRevision: number): void;
  capabilityGap(userId: string, gapId: string): CapabilityGap | null;
  capabilityGapInputCurrent(gap: CapabilityGap): boolean;
  capabilityTrainingFeedback(
    evaluationId: string,
  ): readonly { inputJson: string; expectedJson: string; actualJson: string | null; failureCode: string | null }[];
  capabilityGapForGoal(userId: string, problemId: string, goal: ProblemSourceRef): CapabilityGap | null;
  freezeCapabilityProtocol(input: { programmeId: string; protocol: CapabilityProtocol; cases: readonly CapabilityCase[] }): void;
  capabilityProtocol(evaluationId: string): CapabilityProtocol | null;
  capabilityTrainingMaterials(evaluationId: string): readonly {
    caseId: string;
    inputJson: string | null;
    oracleJson: string | null;
  }[];
  capabilityTrainingSourceIds(evaluationId: string): readonly string[];
  comparisonInitialLibrary(outerEvaluationId: string): CapabilityProtocol['initialLibrary'];
  markComparisonGap(gapId: string, outerId: string): void;
}

/** EV freezes the criterion before its producer receives only the training read port. */
export class CapabilityEvaluation {
  constructor(
    private readonly dependencies: {
      repository: EvaluationRepository;
      dailyModelCalls: () => number;
      modelTokenLimit: (snapshot: CapabilityBuildSnapshot) => number;
      runtimeDigest: string;
      initialLibrary: () => CapabilityProtocol['initialLibrary'];
    },
  ) {}

  effectEnvelope(evaluationId: string | null): CapabilityProtocol['effectEnvelope'] {
    const protocol = evaluationId === null ? null : this.dependencies.repository.capabilityProtocol(evaluationId);
    if (protocol === null) throw new Error('CAPABILITY_PROTOCOL_UNAVAILABLE');
    return protocol.effectEnvelope;
  }

  initialLibrary(evaluationId: string | null): CapabilityProtocol['initialLibrary'] {
    return evaluationId === null ? [] : (this.dependencies.repository.capabilityProtocol(evaluationId)?.initialLibrary ?? []);
  }
  comparisonGoal(evaluationId: string | null): string | null {
    return evaluationId === null ? null : (this.dependencies.repository.capabilityProtocol(evaluationId)?.comparison?.goal ?? null);
  }

  prepare(input: {
    programmeId: string;
    userId: string;
    problemId: string;
    goalRef: ProblemSourceRef;
    model: CapabilityBuildSnapshot;
    evaluationWindowDays: number;
    gapRef?: { readonly gapId: string; readonly expectedRevision: number };
    comparison?: NonNullable<CapabilityProtocol['comparison']> & { readonly generatorSeed: number; readonly validUntilMs: number };
  }): { readonly gapId: string; readonly evaluationId: string; readonly gapGeneration: number } {
    const existing =
      input.comparison !== undefined
        ? null
        : input.gapRef === undefined
          ? this.dependencies.repository.capabilityGapForGoal(input.userId, input.problemId, input.goalRef)
          : this.gapTarget(input.userId, input.gapRef).gap;
    if (existing !== null && existing.candidateCount > 0) throw new Error('CAPABILITY_LEARNING_GAP_REQUIRES_NEW_FACTS');
    if (existing !== null && (existing.state !== 'READY' || existing.nextStep !== 'BUILD_METHOD')) throw new Error('CAPABILITY_LEARNING_GAP_NOT_BUILDABLE');
    const nowMs = Date.now(),
      gapId = existing?.gapId ?? randomUUID();
    const initialLibrary =
      input.comparison === undefined
        ? this.dependencies.initialLibrary()
        : this.dependencies.repository.comparisonInitialLibrary(input.comparison.outerEvaluationId);
    const gap =
      existing ??
      CapabilityGapSchema.parse({
        gapId,
        programmeId: input.programmeId,
        userId: input.userId,
        problemClass: 'CHANGE_EXPLANATION_V1',
        revision: 1,
        generation: 1,
        candidateCount: 0,
        state: 'READY',
        trigger: 'USER_REQUEST',
        problemIds: [input.problemId],
        episodes: [],
        causes: [{ kind: 'UNCERTAIN', reasonCode: 'USER_REQUEST_REQUIRES_INDEPENDENT_VALIDATION', evidenceRefs: [input.goalRef] }],
        goalEvidenceRefs: [input.goalRef],
        currentMethodRevisionIds: initialLibrary.map((item) => item.revisionId),
        existingEvidenceGapId: null,
        improvementCriterion: 'CHANGE_ANALYSIS_ORACLE_V1',
        priority: { goalLinked: true, impact: 'UNKNOWN', verifiable: true, independentGroups: 0 },
        nextStep: 'BUILD_METHOD',
        stopCondition: 'THREE_CANDIDATES_OR_NO_INDEPENDENT_BENEFIT',
        factCutAtMs: nowMs,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });
    if (existing === null) this.dependencies.repository.saveCapabilityGap(gap, 0);
    if (input.comparison !== undefined) this.dependencies.repository.markComparisonGap(gap.gapId, input.comparison.outerEvaluationId);
    return this.freeze(
      input.programmeId,
      gap,
      input.model,
      input.comparison?.validUntilMs ?? nowMs + input.evaluationWindowDays * 86_400_000,
      initialLibrary,
      undefined,
      input.comparison,
    );
  }

  gapTarget(userId: string, input: { readonly gapId: string; readonly expectedRevision: number }) {
    const gap = this.dependencies.repository.capabilityGap(userId, input.gapId);
    if (gap === null || gap.revision !== input.expectedRevision) throw new Error('CAPABILITY_LEARNING_GAP_REVISION_CONFLICT');
    if (gap.state !== 'READY' || gap.nextStep !== 'BUILD_METHOD' || gap.candidateCount !== 0) throw new Error('CAPABILITY_LEARNING_GAP_NOT_BUILDABLE');
    if (!this.dependencies.repository.capabilityGapInputCurrent(gap)) throw new Error('CAPABILITY_LEARNING_GAP_REVISION_CONFLICT');
    return {
      gap,
      problemId: gap.problemIds[0]!,
      goalEvidenceRefs: [gap.goalEvidenceRefs[0]!],
      supportRefs: gap.episodes.flatMap((episode) => episode.evidenceRefs),
    };
  }

  private retrySubject(input: { userId: string; evaluationId: string }) {
    const previous = this.dependencies.repository.capabilityProtocol(input.evaluationId);
    if (previous === null || previous.validUntilMs <= Date.now()) return null;
    const gap = this.dependencies.repository.capabilityGap(input.userId, previous.gapId);
    if (gap === null || gap.state !== 'READY' || gap.generation !== previous.gapGeneration || gap.candidateCount !== previous.candidateOrdinal) return null;
    if (!this.dependencies.repository.capabilityGapInputCurrent(gap)) return null;
    return { previous, gap };
  }

  remainingRetries(input: { userId: string; evaluationId: string }): number {
    const subject = this.retrySubject(input);
    return subject === null ? 0 : Math.max(0, 3 - subject.gap.candidateCount);
  }

  prepareRetry(input: { userId: string; evaluationId: string }) {
    const subject = this.retrySubject(input);
    if (subject === null) return null;
    const { previous, gap } = subject;
    if (gap.candidateCount >= 3) {
      this.hold(input.userId, gap.gapId, 'EXHAUSTED');
      return null;
    }
    return this.freeze(
      gap.programmeId,
      gap,
      previous.model,
      previous.validUntilMs,
      previous.initialLibrary,
      previous.capabilityId,
      previous.comparison,
      previous.effectEnvelope,
    );
  }

  hold(userId: string, gapId: string, state: 'BLOCKED' | 'EXHAUSTED'): void {
    const gap = this.dependencies.repository.capabilityGap(userId, gapId);
    if (gap === null || gap.state !== 'READY') return;
    this.dependencies.repository.saveCapabilityGap({ ...gap, revision: gap.revision + 1, state, nextStep: 'HOLD', updatedAtMs: Date.now() }, gap.revision);
  }

  trainingFeedback(evaluationId: string) {
    return this.dependencies.repository.capabilityTrainingFeedback(evaluationId);
  }

  private freeze(
    programmeId: string,
    gap: CapabilityGap,
    model: CapabilityBuildSnapshot,
    validUntilMs: number,
    initialLibrary: CapabilityProtocol['initialLibrary'],
    capabilityId = this.dependencies.repository.capabilityIdentityForClass(programmeId, gap.problemClass) ?? gap.gapId,
    comparison?: NonNullable<CapabilityProtocol['comparison']> & { readonly generatorSeed?: number },
    previousEnvelope?: CapabilityProtocol['effectEnvelope'],
  ) {
    const nowMs = Date.now(),
      evaluationId = randomUUID();
    const dailyModelCalls = this.dependencies.dailyModelCalls();
    const outer = comparison === undefined ? null : this.dependencies.repository.learningMethodProtocol(comparison.outerEvaluationId);
    if (comparison !== undefined && outer === null) throw new Error('LEARNING_METHOD_PROTOCOL_UNAVAILABLE');
    const effectEnvelope =
      previousEnvelope ??
      outer?.effectEnvelope ??
      (dailyModelCalls > 0 && Math.ceil(CAPABILITY_EVALUATION_MAX_MODEL_CALLS / dailyModelCalls) <= (validUntilMs - nowMs) / 86_400_000
        ? 'BOUNDED_MODEL'
        : 'DETERMINISTIC_ONLY');
    const maxModelCalls = effectEnvelope === 'BOUNDED_MODEL' ? CAPABILITY_EVALUATION_MAX_MODEL_CALLS : CAPABILITY_DETERMINISTIC_MAX_MODEL_CALLS;
    const minimumDays = dailyModelCalls === 0 ? null : Math.ceil(maxModelCalls / dailyModelCalls);
    const protocol = CapabilityProtocolSchema.parse({
      version: 'CAPABILITY_PROTOCOL_V1',
      candidateRepeatPolicy: 'EFFECT_KIND_V1',
      effectEnvelope,
      evaluationId,
      gapId: gap.gapId,
      capabilityId,
      gapRevision: gap.revision,
      gapGeneration: gap.generation,
      candidateOrdinal: gap.candidateCount + 1,
      problemClass: gap.problemClass,
      datasetId: 'CHANGE_ANALYSIS_DATASET_V1',
      generatorVersion: comparison === undefined ? 'CHANGE_ANALYSIS_CASES_V2' : 'CHANGE_ANALYSIS_COMPARISON_CASES_V2',
      generatorSeed: comparison?.generatorSeed ?? randomInt(1, 0x100000000),
      bootstrapSeed: randomInt(1, 0x100000000),
      criterion: gap.improvementCriterion,
      minimumTrainingScore: 0.8,
      ablation: 'REMOVE_FIRST_COMPUTE_V1',
      model,
      runtimeDigest: this.dependencies.runtimeDigest,
      schemaVersion: this.dependencies.repository.capabilitySchemaVersion(),
      selectorVersion: CAPABILITY_SELECTOR_VERSION,
      promptVersion: CAPABILITY_PROTOCOL_PROMPT_VERSION,
      initialLibrary,
      ...(comparison === undefined
        ? {}
        : {
            comparison: {
              outerEvaluationId: comparison.outerEvaluationId,
              phase: comparison.phase,
              ordinal: comparison.ordinal,
              family: comparison.family,
              goal: comparison.goal,
            },
          }),
      repeats: { A: 3, B: 3, C: effectEnvelope === 'BOUNDED_MODEL' ? 3 : 1, ABLATION: effectEnvelope === 'BOUNDED_MODEL' ? 3 : 1 },
      budget: {
        maxModelCalls,
        maxTokens: maxModelCalls * this.dependencies.modelTokenLimit(model),
        maxTokensPerCall: this.dependencies.modelTokenLimit(model),
        maxElapsedMs: 15 * 60_000,
        dailyModelCalls,
        minimumDays,
        evidenceAvailability: minimumDays === null || minimumDays > (validUntilMs - nowMs) / 86_400_000 ? 'EVIDENCE_UNAVAILABLE' : 'AVAILABLE',
      },
      createdAtMs: nowMs,
      validUntilMs,
    });
    this.dependencies.repository.freezeCapabilityProtocol({
      programmeId,
      protocol,
      cases: generateChangeAnalysisCases(protocol, (root) => this.dependencies.repository.capabilityCaseGroupSeen(protocol.datasetId, root)),
    });
    return { gapId: gap.gapId, evaluationId, gapGeneration: gap.generation };
  }

  trainingExamples(evaluationId: string): readonly { readonly inputJson: string; readonly expectedJson: string }[] {
    return this.trainingCases(evaluationId).map(({ inputJson, expectedJson }) => ({ inputJson, expectedJson }));
  }
  trainingCases(evaluationId: string): readonly { readonly caseId: string; readonly inputJson: string; readonly expectedJson: string }[] {
    return this.dependencies.repository.capabilityTrainingMaterials(evaluationId).map((item) => {
      if (item.inputJson === null || item.oracleJson === null) throw new Error('CAPABILITY_TRAINING_MATERIAL_UNAVAILABLE');
      return { caseId: item.caseId, inputJson: item.inputJson, expectedJson: item.oracleJson };
    });
  }
  trainingSourceIds(evaluationId: string | null): readonly string[] {
    return evaluationId === null ? [] : this.dependencies.repository.capabilityTrainingSourceIds(evaluationId);
  }
}
