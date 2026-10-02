import { createHash, randomUUID } from 'node:crypto';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import { canonicalJson } from '../../support/canonical-json.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import type { ModelAttemptObserver } from '../cognition/cognition-model-port.js';
import { CognitionModelCallAborted, CognitionModelPermanentFailure, CognitionModelTransientFailure } from '../cognition/cognition-model-port.js';
import { type DataEligibilityPort, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { freezeModelInputPermissions, type ModelInputPermission, modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import type { CognitionModelProfile, LlmStructuredOutputMode, ModelAdapterKind, ModelDestinationPolicy } from '../user-control/user-control-contract.js';
import type { ContextRepository } from './context-contract.js';
import {
  CONTEXT_RENDERER_VERSION,
  type LiveRetrievalTrace,
  type PackagedContextCandidate,
  retrievalExecutionReceiptsAreConsistent,
} from './context-contract.js';
import { contextModelCallObserver } from './context-model-call-observer.js';
import { contextModelPermissionFence } from './context-model-permission-fence.js';
import { CONTEXT_POLICY_SELECTION_VERSION } from './context-policy-selection.js';
import { BENCHMARK_CASES, BENCHMARK_DIGEST, benchmarkPasses, providerIdentityMatches } from './evidence-answer-benchmark.js';
import {
  EVIDENCE_ANSWER_PACKAGING_VERSION,
  EVIDENCE_ANSWER_RENDERER_VERSION,
  EVIDENCE_ANSWER_SERIALIZER_VERSION,
  EVIDENCE_ANSWER_VALIDATOR_VERSION,
  EVIDENCE_QA_BENCHMARK_THRESHOLD_PERMILLE,
  EVIDENCE_QA_BENCHMARK_VERSION,
  EVIDENCE_QA_MUTABLE_ALIAS_TTL_MS,
  type EvaluationQaProfileRef,
  type EvaluationQaQualificationCaseInput,
  type EvaluationQaQualificationPlan,
  type EvaluationQaQualificationSaveInput,
  type EvidenceAnswer,
  type EvidenceAnswerModelIdentityKind,
  type EvidenceAnswerRetrievalMode,
  type EvidenceAnswerVectorBinding,
  type EvidenceQaQualificationReceipt,
  type EvidenceQaQualificationRepository,
  type EvidenceQaQualificationStatus,
  evidenceAnswerRetrievalMode,
  executableEvidenceAnswerRetrievalModes,
} from './evidence-answer-contract.js';
import { readEvidenceAnswerInputCut } from './evidence-answer-input-cut.js';
import {
  EVIDENCE_ANSWER_ADAPTER_VERSION,
  EVIDENCE_ANSWER_MODEL_PURPOSE,
  EVIDENCE_ANSWER_PROMPT_VERSION,
  EVIDENCE_ANSWER_SCHEMA_VERSION,
  type EvidenceAnswerModelPort,
} from './evidence-answer-model-port.js';
import { createOpaqueModelRequestAliases } from './opaque-model-request-alias.js';
import { RETRIEVAL_POLICY_VERSION, taskRequiresSynthesis } from './retrieval-shortcut.js';
import { RETRIEVAL_TERMS_VERSION } from './retrieval-terms.js';
import { TASK_QUERY_VERSION } from './task-query.js';

export const EVIDENCE_ANSWER_RETRIEVAL_POLICY_VERSION = RETRIEVAL_POLICY_VERSION;
export const EVIDENCE_ANSWER_RELATION_POLICY_VERSION = 'accepted-relation-expansion-v1';
const FINAL_RECHECK_RESERVE_MS = 100;

export type EvidenceAnswerAdapterFactory = (input: {
  readonly adapterKind?: ModelAdapterKind | undefined;
  readonly structuredOutput?: LlmStructuredOutputMode | undefined;
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly credentialSecret: string | null;
  readonly destination: ModelDestinationPolicy;
  readonly inputBudgetTokens: number;
  readonly outputBudgetTokens: number;
}) => EvidenceAnswerModelPort;

interface ActiveLlmProfile extends CognitionModelProfile {
  readonly limits: {
    readonly kind: 'LLM';
    readonly inputBudgetTokens: number;
    readonly outputBudgetTokens: number;
    readonly structuredOutput?: LlmStructuredOutputMode | undefined;
    readonly timeoutMs: number;
  };
  readonly capabilityFingerprint: string;
}

interface AnswerAccess {
  readonly inputPermissions: readonly ModelInputPermission[];
  readonly profile: ActiveLlmProfile;
  readonly permissionId: string;
  readonly permissionGeneration: number;
}

type CredentialResolution = { readonly state: 'READY'; readonly secret: string | null } | { readonly state: 'MISSING' } | { readonly state: 'FAILED' };

interface EvidenceAnswerBindingSnapshot {
  readonly llm: ActiveLlmProfile;
  readonly vector: EvidenceAnswerVectorBinding | null;
  readonly reranker: (CognitionModelProfile & { readonly capabilityFingerprint: string }) | null;
}

/** Context-owned optional answer stage. Qualification is a narrow conditional
 * fact; it never grants real-content processing and never becomes a verifier. */
export class EvidenceAnswerStage {
  constructor(
    private readonly dependencies: {
      readonly repository: EvidenceQaQualificationRepository;
      readonly profiles: () => readonly CognitionModelProfile[];
      readonly allowProductionProfile?: ((profileId: string, generation: number) => boolean) | undefined;
      readonly userId: () => string;
      readonly sourceAllowed?: (sourceId: string) => boolean;
      readonly dataLifecycle: DataEligibilityPort;
      readonly credentials: SecureCredentialStore;
      readonly credentialService: string;
      readonly adapterFactory: EvidenceAnswerAdapterFactory;
      readonly vectorBinding: () => EvidenceAnswerVectorBinding | null;
      readonly policyPayloadDigest: () => string;
      readonly modelCallFacts: Pick<ContextRepository, 'modelCallSent' | 'modelCallSettled'>;
      readonly modelCallRetentionDays: () => number;
      readonly nowMs: () => number;
      readonly deadlineNowMs: () => number;
    },
  ) {}

  status(): EvidenceQaQualificationStatus {
    const binding = this.bindingSnapshot();
    if (binding === null) {
      return {
        state: 'PROFILE_UNAVAILABLE',
        qualifiedModes: 0,
        executableModes: 0,
        modelIdentityKind: null,
        expiresAtMs: null,
      };
    }
    const modes = this.executableModes(binding);
    const receipts = modes.map((mode) => this.dependencies.repository.latest(this.bindingDigest(binding, mode), mode));
    const present = receipts.filter((receipt): receipt is EvidenceQaQualificationReceipt => receipt !== null);
    if (present.length !== modes.length) {
      return {
        state: 'UNQUALIFIED',
        qualifiedModes: present.length,
        executableModes: modes.length,
        modelIdentityKind: present[0]?.modelIdentityKind ?? null,
        expiresAtMs: present[0]?.expiresAtMs ?? null,
      };
    }
    const earliestExpiry = present.reduce<number | null>(
      (earliest, receipt) => (receipt.expiresAtMs === null ? earliest : earliest === null ? receipt.expiresAtMs : Math.min(earliest, receipt.expiresAtMs)),
      null,
    );
    return {
      state: earliestExpiry !== null && earliestExpiry <= this.dependencies.nowMs() ? 'EXPIRED' : 'QUALIFIED',
      qualifiedModes: present.length,
      executableModes: modes.length,
      modelIdentityKind: present[0]!.modelIdentityKind,
      expiresAtMs: earliestExpiry,
    };
  }

  isCurrent(answer: EvidenceAnswer, policyPayloadDigest?: string): boolean {
    if (answer.kind === 'EVIDENCE_LIST_ONLY') return true;
    const binding = this.bindingSnapshot();
    if (binding === null || this.bindingDigest(binding, answer.retrievalMode, policyPayloadDigest) !== answer.bindingDigest) return false;
    const access =
      answer.inputPermissions === undefined
        ? this.access(binding.llm)
        : {
            profile: binding.llm,
            permissionId: answer.permissionId,
            permissionGeneration: answer.permissionGeneration,
            inputPermissions: answer.inputPermissions,
          };
    if (access === null || !this.sameAccess(access, EVIDENCE_ANSWER_MODEL_PURPOSE)) return false;
    const qualification = this.dependencies.repository.latest(answer.bindingDigest, answer.retrievalMode);
    return (
      qualification?.qualificationId === answer.qualificationId &&
      qualification.profileId === binding.llm.profileId &&
      qualification.profileGeneration === binding.llm.generation &&
      (qualification.expiresAtMs === null || qualification.expiresAtMs > this.dependencies.nowMs()) &&
      access.permissionId === answer.permissionId &&
      access.permissionGeneration === answer.permissionGeneration
    );
  }

  listOnlyByUserChoice(sourceIds: readonly string[] = []): boolean {
    const active = this.dependencies.profiles().find((profile) => profile.role === 'LLM' && profile.state === 'active');
    if (active === undefined) return true;
    const binding = this.bindingSnapshot();
    return binding !== null && this.access(binding.llm, EVIDENCE_ANSWER_MODEL_PURPOSE, false, sourceIds) === null;
  }

  async qualify(input: {
    readonly modelIdentityKind: EvidenceAnswerModelIdentityKind;
    readonly signal: AbortSignal;
    readonly policyPayloadDigest?: string;
  }): Promise<void> {
    const binding = this.bindingSnapshot();
    if (binding === null) throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'active LLM unavailable');
    const credential = await this.credential(binding.llm);
    if (credential.state === 'FAILED') {
      throw new CognitionModelTransientFailure('MODEL_CREDENTIAL_UNAVAILABLE', 'active LLM credential could not be read');
    }
    if (credential.state === 'MISSING') {
      throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'active LLM credential is missing');
    }
    const adapter = this.adapter(binding.llm, credential.secret);
    const modes = this.executableModes(binding);
    const qualifiedAtMs = this.dependencies.nowMs();
    const deadlineMs = Date.now() + binding.llm.limits.timeoutMs;
    const attempt = contextModelCallObserver(
      this.dependencies.modelCallFacts,
      {
        kind: 'QUALIFICATION',
        id: randomUUID(),
        expiresAtMs: qualifiedAtMs + this.dependencies.modelCallRetentionDays() * 86_400_000,
      },
      'QA_QUALIFICATION',
    );
    attempt.bindProfile?.({
      role: 'LLM',
      profileId: binding.llm.profileId,
      profileGeneration: binding.llm.generation,
      destinationFingerprint: modelDestinationFingerprint(binding.llm.destination),
      permissionId: null,
      permissionGeneration: null,
    });
    const receipts: EvidenceQaQualificationReceipt[] = [];
    let expectedFingerprint: string | null | undefined =
      input.policyPayloadDigest === undefined
        ? undefined
        : modes
            .map((mode) => this.dependencies.repository.latest(this.bindingDigest(binding, mode, input.policyPayloadDigest), mode)?.providerFingerprint)
            .find((fingerprint) => fingerprint !== undefined);
    for (const mode of modes) {
      let passed = 0;
      for (const [caseIndex] of BENCHMARK_CASES.entries()) {
        if (!this.qualificationBindingIsCurrent(binding, modes, input.policyPayloadDigest)) {
          throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'model or retrieval binding drifted during qualification');
        }
        expectedFingerprint = await this.runBenchmarkCase({
          adapter,
          binding,
          mode,
          caseIndex,
          signal: input.signal,
          deadlineMs,
          attempt,
          modelIdentityKind: input.modelIdentityKind,
          expectedFingerprint,
        });
        passed += 1;
      }
      receipts.push({
        qualificationId: randomUUID(),
        bindingDigest: this.bindingDigest(binding, mode, input.policyPayloadDigest),
        retrievalMode: mode,
        profileId: binding.llm.profileId,
        profileGeneration: binding.llm.generation,
        modelId: binding.llm.modelId,
        modelIdentityKind: input.modelIdentityKind,
        providerFingerprint: expectedFingerprint ?? null,
        benchmarkVersion: EVIDENCE_QA_BENCHMARK_VERSION,
        benchmarkDigest: BENCHMARK_DIGEST,
        benchmarkThresholdPermille: EVIDENCE_QA_BENCHMARK_THRESHOLD_PERMILLE,
        benchmarkCaseCount: BENCHMARK_CASES.length,
        benchmarkPassedCount: passed,
        qualifiedAtMs,
        expiresAtMs: input.modelIdentityKind === 'MUTABLE_ALIAS' ? qualifiedAtMs + EVIDENCE_QA_MUTABLE_ALIAS_TTL_MS : null,
      });
    }
    if (!this.qualificationBindingIsCurrent(binding, modes, input.policyPayloadDigest)) {
      throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'LLM profile drifted during qualification');
    }
    this.dependencies.repository.save(receipts);
  }

  evaluationQualificationPlan(input: {
    readonly mode: EvidenceAnswerRetrievalMode;
    readonly policyPayloadDigest: string;
    readonly profileRef?: EvaluationQaProfileRef;
    readonly modelIdentityKind?: EvidenceAnswerModelIdentityKind;
  }): EvaluationQaQualificationPlan {
    if (!/^[0-9a-f]{64}$/u.test(input.policyPayloadDigest)) throw new Error('EVIDENCE_QA_POLICY_DIGEST_INVALID');
    const binding = this.bindingSnapshot(input.profileRef);
    if (binding === null || !this.executableModes(binding).includes(input.mode)) return { state: 'PROFILE_UNAVAILABLE' };
    if (this.access(binding.llm, 'EVOLUTION_EVALUATION') === null) return { state: 'PERMISSION_REQUIRED' };
    const bindingDigest = this.bindingDigest(binding, input.mode, input.policyPayloadDigest);
    const existing = this.dependencies.repository.latest(bindingDigest, input.mode);
    const modelIdentityKind =
      input.modelIdentityKind ??
      existing?.modelIdentityKind ??
      this.dependencies.repository.latest(this.bindingDigest(binding, input.mode), input.mode)?.modelIdentityKind;
    if (modelIdentityKind === undefined) return { state: 'IDENTITY_KIND_REQUIRED' };
    const qualified =
      existing !== null &&
      existing.modelIdentityKind === modelIdentityKind &&
      (existing.expiresAtMs === null || existing.expiresAtMs > this.dependencies.nowMs());
    return {
      state: qualified ? 'QUALIFIED' : 'READY',
      profileRef: { profileId: binding.llm.profileId, generation: binding.llm.generation },
      bindingDigest,
      modelIdentityKind,
      providerFingerprint: existing?.modelIdentityKind === modelIdentityKind ? existing.providerFingerprint : null,
      expiredQualification:
        !qualified && existing?.modelIdentityKind === modelIdentityKind && existing.expiresAtMs !== null && existing.expiresAtMs <= this.dependencies.nowMs(),
      timeoutMs: binding.llm.limits.timeoutMs,
      caseCount: BENCHMARK_CASES.length,
    };
  }

  async runEvaluationQualificationCase(input: EvaluationQaQualificationCaseInput): Promise<string | null> {
    const current = this.evaluationQualificationPlan({
      mode: input.mode,
      policyPayloadDigest: input.policyPayloadDigest,
      profileRef: input.plan.profileRef,
      modelIdentityKind: input.plan.modelIdentityKind,
    });
    if (current.state !== 'READY' || current.bindingDigest !== input.plan.bindingDigest || input.caseIndex < 0 || input.caseIndex >= current.caseCount)
      throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'evaluation QA binding changed');
    const binding = this.bindingSnapshot(current.profileRef);
    const access = binding === null ? null : this.access(binding.llm, 'EVOLUTION_EVALUATION');
    if (binding === null || access === null) throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'evaluation QA permission changed');
    const credential = await this.credential(binding.llm);
    if (credential.state !== 'READY') throw new CognitionModelTransientFailure('MODEL_CREDENTIAL_UNAVAILABLE', 'evaluation QA credential unavailable');
    input.attempt.bindProfile?.({
      role: 'LLM',
      profileId: binding.llm.profileId,
      profileGeneration: binding.llm.generation,
      destinationFingerprint: modelDestinationFingerprint(binding.llm.destination),
      permissionId: access.permissionId,
      permissionGeneration: access.permissionGeneration,
      inputPermissions: access.inputPermissions,
    });
    const fingerprint = await this.runBenchmarkCase({
      adapter: this.adapter(binding.llm, credential.secret),
      binding,
      mode: input.mode,
      caseIndex: input.caseIndex,
      signal: input.signal,
      deadlineMs: Math.min(input.deadlineMs, Date.now() + binding.llm.limits.timeoutMs),
      attempt: input.attempt,
      modelIdentityKind: input.plan.modelIdentityKind,
      expectedFingerprint: input.expectedFingerprint,
    });
    const after = this.evaluationQualificationPlan({
      mode: input.mode,
      policyPayloadDigest: input.policyPayloadDigest,
      profileRef: input.plan.profileRef,
      modelIdentityKind: input.plan.modelIdentityKind,
    });
    if (after.state !== 'READY' || after.bindingDigest !== input.plan.bindingDigest) {
      throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'evaluation QA binding changed after response');
    }
    return fingerprint;
  }

  saveEvaluationQualification(input: EvaluationQaQualificationSaveInput): void {
    const current = this.evaluationQualificationPlan({
      mode: input.mode,
      policyPayloadDigest: input.policyPayloadDigest,
      profileRef: input.plan.profileRef,
      modelIdentityKind: input.plan.modelIdentityKind,
    });
    if (current.state !== 'READY' || current.bindingDigest !== input.plan.bindingDigest)
      throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'evaluation QA binding changed before commit');
    const binding = this.bindingSnapshot(current.profileRef);
    if (binding === null) throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'evaluation QA profile changed');
    this.dependencies.repository.save([
      {
        qualificationId: randomUUID(),
        bindingDigest: current.bindingDigest,
        retrievalMode: input.mode,
        profileId: current.profileRef.profileId,
        profileGeneration: current.profileRef.generation,
        modelId: binding.llm.modelId,
        modelIdentityKind: current.modelIdentityKind,
        providerFingerprint: input.providerFingerprint,
        benchmarkVersion: EVIDENCE_QA_BENCHMARK_VERSION,
        benchmarkDigest: BENCHMARK_DIGEST,
        benchmarkThresholdPermille: EVIDENCE_QA_BENCHMARK_THRESHOLD_PERMILLE,
        benchmarkCaseCount: current.caseCount,
        benchmarkPassedCount: current.caseCount,
        qualifiedAtMs: input.qualifiedAtMs,
        expiresAtMs: current.modelIdentityKind === 'MUTABLE_ALIAS' ? input.qualifiedAtMs + EVIDENCE_QA_MUTABLE_ALIAS_TTL_MS : null,
      },
    ]);
  }

  async answer(input: {
    readonly question: string;
    readonly sourceIds?: readonly string[];
    readonly retrievalTrace: LiveRetrievalTrace;
    readonly candidates: readonly PackagedContextCandidate[];
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly recheck: () => Promise<boolean>;
    readonly attempt?: ModelAttemptObserver;
    readonly policyPayloadDigest?: string;
  }): Promise<EvidenceAnswer> {
    return this.answerWithBinding(input);
  }

  async previewAnswer(input: {
    readonly question: string;
    readonly sourceIds?: readonly string[];
    readonly retrievalTrace: LiveRetrievalTrace;
    readonly candidates: readonly PackagedContextCandidate[];
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly recheck: () => Promise<boolean>;
    readonly attempt: ModelAttemptObserver;
    readonly policyPayloadDigest: string;
    readonly profileRef: EvaluationQaProfileRef;
  }): Promise<EvidenceAnswer> {
    return this.answerWithBinding(input, { profileRef: input.profileRef, policyPayloadDigest: input.policyPayloadDigest });
  }

  private async answerWithBinding(
    input: {
      readonly question: string;
      readonly sourceIds?: readonly string[];
      readonly retrievalTrace: LiveRetrievalTrace;
      readonly candidates: readonly PackagedContextCandidate[];
      readonly deadlineMs: number;
      readonly signal: AbortSignal;
      readonly recheck: () => Promise<boolean>;
      readonly attempt?: ModelAttemptObserver;
      readonly policyPayloadDigest?: string;
    },
    evaluation?: { readonly profileRef: EvaluationQaProfileRef; readonly policyPayloadDigest: string },
  ): Promise<EvidenceAnswer> {
    if (input.question.trim().length === 0) return listOnly('QUESTION_UNAVAILABLE');
    if (!taskRequiresSynthesis(input.question)) return listOnly('SYNTHESIS_NOT_REQUESTED');
    const evidence = readEvidenceAnswerInputCut(input.candidates);
    if (evidence === null) return listOnly('OWNER_STALE');
    if (evidence.length === 0) return listOnly('NO_EVIDENCE');
    const binding = this.bindingSnapshot(evaluation?.profileRef);
    if (binding === null) return listOnly('PROFILE_UNAVAILABLE');
    const mode = evidenceAnswerRetrievalMode(input.retrievalTrace);
    if (!traceMatchesBinding(input.retrievalTrace, binding)) return listOnly('OWNER_STALE');
    const policyPayloadDigest = evaluation?.policyPayloadDigest ?? input.policyPayloadDigest;
    const bindingDigest = this.bindingDigest(binding, mode, policyPayloadDigest);
    const qualification = this.dependencies.repository.latest(bindingDigest, mode);
    if (qualification === null) return listOnly('QUALIFICATION_REQUIRED');
    if (qualification.expiresAtMs !== null && qualification.expiresAtMs <= this.dependencies.nowMs()) {
      return listOnly('QUALIFICATION_EXPIRED');
    }
    const purpose = evaluation === undefined ? EVIDENCE_ANSWER_MODEL_PURPOSE : 'EVOLUTION_EVALUATION';
    const sourceIds = [...new Set([...(input.sourceIds ?? []), ...evidence.map((span) => span.sourceId)])];
    const access = this.access(binding.llm, purpose, true, sourceIds);
    if (access === null) return listOnly('PERMISSION_REQUIRED');
    if (input.deadlineMs - this.dependencies.deadlineNowMs() <= FINAL_RECHECK_RESERVE_MS) {
      return listOnly('MODEL_FAILURE');
    }
    if (
      !(await input.recheck()) ||
      !this.answerBindingIsCurrent(binding, mode, bindingDigest, evaluation, policyPayloadDigest) ||
      !this.sameAccess(access, purpose, evaluation?.profileRef)
    )
      return listOnly('OWNER_STALE');
    const aliases = createOpaqueModelRequestAliases(evidence.length);
    try {
      const credential = await this.credential(binding.llm);
      if (credential.state === 'FAILED') return listOnly('MODEL_FAILURE');
      if (credential.state === 'MISSING') return listOnly('PROFILE_UNAVAILABLE');
      if (input.deadlineMs - this.dependencies.deadlineNowMs() <= FINAL_RECHECK_RESERVE_MS) {
        return listOnly('MODEL_FAILURE');
      }
      if (
        !(await input.recheck()) ||
        !this.answerBindingIsCurrent(binding, mode, bindingDigest, evaluation, policyPayloadDigest) ||
        !this.sameAccess(access, purpose, evaluation?.profileRef)
      )
        return listOnly('OWNER_STALE');
      const adapter = this.adapter(binding.llm, credential.secret);
      input.attempt?.bindProfile?.({
        role: 'LLM',
        profileId: binding.llm.profileId,
        profileGeneration: binding.llm.generation,
        destinationFingerprint: modelDestinationFingerprint(binding.llm.destination),
        permissionId: access.permissionId,
        permissionGeneration: access.permissionGeneration,
        inputPermissions: access.inputPermissions,
      });
      const result = await adapter.answer(
        {
          question: input.question,
          retrievalMode: mode,
          evidence: evidence.map((entry, index) => ({ alias: aliases[index]!, quote: entry.quote })),
        },
        {
          signal: input.signal,
          deadlineMs: Date.now() + Math.min(binding.llm.limits.timeoutMs, input.deadlineMs - this.dependencies.deadlineNowMs() - FINAL_RECHECK_RESERVE_MS),
          attempt: contextModelPermissionFence(
            input.attempt,
            () =>
              this.sameAccess(access, purpose, evaluation?.profileRef) &&
              this.answerBindingIsCurrent(binding, mode, bindingDigest, evaluation, policyPayloadDigest),
          ),
        },
      );
      if (!providerIdentityMatches(qualification, result.providerModel, result.providerFingerprint)) {
        return listOnly('OWNER_STALE');
      }
      if (
        !(await input.recheck()) ||
        !this.answerBindingIsCurrent(binding, mode, bindingDigest, evaluation, policyPayloadDigest) ||
        !this.sameAccess(access, purpose, evaluation?.profileRef)
      )
        return listOnly('OWNER_STALE');
      const receipt = {
        qualificationId: qualification.qualificationId,
        bindingDigest,
        retrievalMode: mode,
        permissionId: access.permissionId,
        permissionGeneration: access.permissionGeneration,
        inputPermissions: [...access.inputPermissions],
      };
      if (result.output.kind === 'ABSTAIN') {
        return { kind: 'ABSTAIN', reasonCode: result.output.reasonCode, ...receipt };
      }
      const byAlias = new Map(aliases.map((alias, index) => [alias, evidence[index]!.evidenceSpanId]));
      const claims: Array<{ text: string; evidenceSpanIds: string[] }> = [];
      for (const claim of result.output.claims) {
        const evidenceSpanIds: string[] = [];
        for (const citation of claim.citations) {
          const evidenceSpanId = byAlias.get(citation);
          if (evidenceSpanId === undefined) return listOnly('MODEL_FAILURE');
          evidenceSpanIds.push(evidenceSpanId);
        }
        claims.push({ text: claim.text, evidenceSpanIds });
      }
      return {
        kind: 'ANSWER',
        claims,
        ...receipt,
      };
    } catch (error) {
      if (error instanceof CognitionModelCallAborted || error instanceof CognitionModelPermanentFailure || error instanceof CognitionModelTransientFailure)
        return listOnly('MODEL_FAILURE');
      throw error;
    }
  }

  private async runBenchmarkCase(input: {
    readonly adapter: EvidenceAnswerModelPort;
    readonly binding: EvidenceAnswerBindingSnapshot;
    readonly mode: EvidenceAnswerRetrievalMode;
    readonly caseIndex: number;
    readonly signal: AbortSignal;
    readonly deadlineMs: number;
    readonly attempt: ModelAttemptObserver;
    readonly modelIdentityKind: EvidenceAnswerModelIdentityKind;
    readonly expectedFingerprint: string | null | undefined;
  }): Promise<string | null> {
    const benchmark = BENCHMARK_CASES[input.caseIndex];
    if (benchmark === undefined) throw new Error('EVIDENCE_QA_BENCHMARK_CASE_INVALID');
    const alias = createOpaqueModelRequestAliases(1)[0]!;
    const result = await input.adapter.answer(
      {
        question: benchmark.question,
        retrievalMode: input.mode,
        evidence: [{ alias, quote: benchmark.quote }],
      },
      { signal: input.signal, deadlineMs: input.deadlineMs, attempt: input.attempt },
    );
    if (result.providerModel !== input.binding.llm.modelId) {
      throw new CognitionModelPermanentFailure('MODEL_IDENTITY_DRIFT', 'provider model drifted during qualification');
    }
    if (!benchmarkPasses(benchmark, alias, result.output)) {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', `evidence QA benchmark failed for ${input.mode}`);
    }
    if (input.modelIdentityKind === 'MUTABLE_ALIAS' && result.providerFingerprint === null) {
      throw new CognitionModelPermanentFailure('MODEL_IDENTITY_DRIFT', 'a mutable model alias requires a provider artifact fingerprint');
    }
    if (input.expectedFingerprint !== undefined && result.providerFingerprint !== input.expectedFingerprint) {
      throw new CognitionModelPermanentFailure('MODEL_IDENTITY_DRIFT', 'provider artifact drifted during qualification');
    }
    return result.providerFingerprint;
  }

  private bindingSnapshot(profileRef?: EvaluationQaProfileRef): EvidenceAnswerBindingSnapshot | null {
    const profiles = this.dependencies.profiles();
    const profile = profiles.find(
      (candidate) =>
        candidate.role === 'LLM' &&
        (profileRef === undefined
          ? candidate.state === 'active'
          : candidate.profileId === profileRef.profileId &&
            candidate.generation === profileRef.generation &&
            (candidate.state === 'active' || candidate.state === 'verified')),
    );
    if (profile?.limits.kind !== 'LLM' || profile.capabilityFingerprint === null) return null;
    const reranker = profiles.find((candidate) => candidate.role === 'RERANKER' && candidate.state === 'active' && candidate.capabilityFingerprint !== null);
    return {
      llm: profile as ActiveLlmProfile,
      vector: this.dependencies.vectorBinding(),
      reranker: reranker === undefined ? null : (reranker as CognitionModelProfile & { readonly capabilityFingerprint: string }),
    };
  }

  private access(
    profile: ActiveLlmProfile,
    purpose: 'EVIDENCE_ANSWER' | 'EVOLUTION_EVALUATION' = EVIDENCE_ANSWER_MODEL_PURPOSE,
    enforceRoute = true,
    sourceIds: readonly string[] = [],
  ): AnswerAccess | null {
    if (
      enforceRoute &&
      purpose === EVIDENCE_ANSWER_MODEL_PURPOSE &&
      this.dependencies.allowProductionProfile?.(profile.profileId, profile.generation) === false
    )
      return null;
    const permissions = freezeModelInputPermissions(
      this.dependencies.dataLifecycle,
      this.dependencies.userId(),
      exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: 'LLM',
        modelPurpose: purpose,
        destinationFingerprint: modelDestinationFingerprint(profile.destination),
      }),
      sourceIds,
    );
    if (permissions === null || !sourceIds.every((id) => this.dependencies.sourceAllowed?.(id) !== false)) return null;
    return { profile, permissionId: permissions[0]!.permissionId, permissionGeneration: permissions[0]!.permissionGeneration, inputPermissions: permissions };
  }

  private sameAccess(
    expected: AnswerAccess,
    purpose: 'EVIDENCE_ANSWER' | 'EVOLUTION_EVALUATION' = EVIDENCE_ANSWER_MODEL_PURPOSE,
    profileRef?: EvaluationQaProfileRef,
  ): boolean {
    const binding = this.bindingSnapshot(profileRef);
    const current = binding?.llm;
    return (
      current?.profileId === expected.profile.profileId &&
      current.generation === expected.profile.generation &&
      current.capabilityFingerprint === expected.profile.capabilityFingerprint &&
      (purpose !== EVIDENCE_ANSWER_MODEL_PURPOSE || this.dependencies.allowProductionProfile?.(current.profileId, current.generation) !== false) &&
      modelInputPermissionsCurrent(this.dependencies.dataLifecycle, this.dependencies.userId(), expected.inputPermissions) &&
      expected.inputPermissions.every(
        (ref) => ref.permissionScope.source.mode === 'ANY' || this.dependencies.sourceAllowed?.(ref.permissionScope.source.value) !== false,
      )
    );
  }

  private async credential(profile: ActiveLlmProfile): Promise<CredentialResolution> {
    if (profile.credentialRef === null) return { state: 'READY', secret: null };
    try {
      const secret = await this.dependencies.credentials.read(this.dependencies.credentialService, profile.credentialRef);
      return secret === null ? { state: 'MISSING' } : { state: 'READY', secret };
    } catch {
      return { state: 'FAILED' };
    }
  }

  private adapter(profile: ActiveLlmProfile, credentialSecret: string | null): EvidenceAnswerModelPort {
    return this.dependencies.adapterFactory({
      adapterKind: profile.adapterKind,
      structuredOutput: profile.limits.structuredOutput,
      endpointUrl: profile.endpointUrl,
      modelId: profile.modelId,
      credentialSecret,
      destination: profile.destination,
      inputBudgetTokens: profile.limits.inputBudgetTokens,
      outputBudgetTokens: profile.limits.outputBudgetTokens,
    });
  }

  private executableModes(binding: EvidenceAnswerBindingSnapshot): readonly EvidenceAnswerRetrievalMode[] {
    return executableEvidenceAnswerRetrievalModes({ vectorAvailable: binding.vector !== null, rerankerAvailable: binding.reranker !== null });
  }

  private qualificationBindingIsCurrent(
    expected: EvidenceAnswerBindingSnapshot,
    modes: readonly EvidenceAnswerRetrievalMode[],
    policyPayloadDigest?: string,
  ): boolean {
    const current = this.bindingSnapshot();
    if (current === null) return false;
    const currentModes = this.executableModes(current);
    return (
      currentModes.length === modes.length &&
      currentModes.every(
        (mode, index) =>
          mode === modes[index] && this.bindingDigest(current, mode, policyPayloadDigest) === this.bindingDigest(expected, mode, policyPayloadDigest),
      )
    );
  }

  private answerBindingIsCurrent(
    expected: EvidenceAnswerBindingSnapshot,
    mode: EvidenceAnswerRetrievalMode,
    digest: string,
    evaluation?: { readonly profileRef: EvaluationQaProfileRef; readonly policyPayloadDigest: string },
    policyPayloadDigest?: string,
  ): boolean {
    const current = this.bindingSnapshot(evaluation?.profileRef);
    return (
      current !== null &&
      this.bindingDigest(expected, mode, policyPayloadDigest) === digest &&
      this.bindingDigest(current, mode, policyPayloadDigest) === digest
    );
  }

  private bindingDigest(
    binding: EvidenceAnswerBindingSnapshot,
    mode: EvidenceAnswerRetrievalMode,
    policyPayloadDigest = this.dependencies.policyPayloadDigest(),
  ): string {
    const vector = mode.includes('V1') ? binding.vector : null;
    if (mode.includes('V1') && vector === null) return 'unavailable';
    const reranker = mode.endsWith('R1') ? binding.reranker : null;
    if (mode.endsWith('R1') && reranker === null) return 'unavailable';
    return createHash('sha256')
      .update(
        canonicalJson({
          profile: {
            profileId: binding.llm.profileId,
            generation: binding.llm.generation,
            modelId: binding.llm.modelId,
            destinationFingerprint: modelDestinationFingerprint(binding.llm.destination),
            capabilityFingerprint: binding.llm.capabilityFingerprint,
          },
          mode,
          vector,
          reranker:
            reranker === null || reranker === undefined
              ? null
              : {
                  profileId: reranker.profileId,
                  generation: reranker.generation,
                  modelId: reranker.modelId,
                  destinationFingerprint: modelDestinationFingerprint(reranker.destination),
                  capabilityFingerprint: reranker.capabilityFingerprint,
                },
          adapterVersion: EVIDENCE_ANSWER_ADAPTER_VERSION,
          promptVersion: EVIDENCE_ANSWER_PROMPT_VERSION,
          schemaVersion: EVIDENCE_ANSWER_SCHEMA_VERSION,
          packagingVersion: EVIDENCE_ANSWER_PACKAGING_VERSION,
          serializerVersion: EVIDENCE_ANSWER_SERIALIZER_VERSION,
          validatorVersion: EVIDENCE_ANSWER_VALIDATOR_VERSION,
          rendererVersion: EVIDENCE_ANSWER_RENDERER_VERSION,
          retrievalPolicyVersion: EVIDENCE_ANSWER_RETRIEVAL_POLICY_VERSION,
          taskQueryVersion: TASK_QUERY_VERSION,
          retrievalTermsVersion: RETRIEVAL_TERMS_VERSION,
          relationPolicyVersion: EVIDENCE_ANSWER_RELATION_POLICY_VERSION,
          contextPolicyPayloadDigest: policyPayloadDigest,
          contextSelectorVersion: CONTEXT_POLICY_SELECTION_VERSION,
          contextRendererVersion: CONTEXT_RENDERER_VERSION,
          benchmarkVersion: EVIDENCE_QA_BENCHMARK_VERSION,
          benchmarkDigest: BENCHMARK_DIGEST,
          benchmarkThresholdPermille: EVIDENCE_QA_BENCHMARK_THRESHOLD_PERMILLE,
        }),
        'utf8',
      )
      .digest('hex');
  }
}

function traceMatchesBinding(trace: LiveRetrievalTrace, binding: EvidenceAnswerBindingSnapshot): boolean {
  if (!retrievalExecutionReceiptsAreConsistent(trace)) return false;
  const vectorMatches =
    trace.vectorState !== 'USED'
      ? trace.vectorReceipt === null
      : binding.vector !== null &&
        trace.vectorReceipt !== null &&
        trace.vectorReceipt.generationId === binding.vector.generationId &&
        trace.vectorReceipt.profileId === binding.vector.profileId &&
        trace.vectorReceipt.profileGeneration === binding.vector.profileGeneration &&
        trace.vectorReceipt.modelId === binding.vector.modelId &&
        trace.vectorReceipt.dimension === binding.vector.dimension &&
        trace.vectorReceipt.destinationFingerprint === binding.vector.destinationFingerprint &&
        trace.vectorReceipt.capabilityFingerprint === binding.vector.capabilityFingerprint;
  const rerankerMatches =
    trace.rerankState !== 'USED'
      ? trace.rerankReceipt === null
      : binding.reranker !== null &&
        trace.rerankReceipt !== null &&
        trace.rerankReceipt.profileId === binding.reranker.profileId &&
        trace.rerankReceipt.profileGeneration === binding.reranker.generation &&
        trace.rerankReceipt.destinationFingerprint === modelDestinationFingerprint(binding.reranker.destination) &&
        trace.rerankReceipt.capabilityFingerprint === binding.reranker.capabilityFingerprint;
  return vectorMatches && rerankerMatches;
}

function listOnly(reasonCode: Extract<EvidenceAnswer, { kind: 'EVIDENCE_LIST_ONLY' }>['reasonCode']): EvidenceAnswer {
  return { kind: 'EVIDENCE_LIST_ONLY', reasonCode };
}
