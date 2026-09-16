import { createHash, randomUUID } from 'node:crypto';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import { canonicalJson } from '../../support/canonical-json.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { CognitionModelCallAborted, CognitionModelPermanentFailure, CognitionModelTransientFailure } from '../cognition/cognition-model-port.js';
import { type DataEligibilityPort, exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { CognitionModelProfile, ModelDestinationPolicy } from '../user-control/user-control-contract.js';
import { type LiveRetrievalTrace, type PackagedContextCandidate, retrievalExecutionReceiptsAreConsistent } from './context-contract.js';
import {
  EVIDENCE_ANSWER_MAX_SPANS,
  EVIDENCE_ANSWER_PACKAGING_VERSION,
  EVIDENCE_ANSWER_RENDERER_VERSION,
  EVIDENCE_ANSWER_SERIALIZER_VERSION,
  EVIDENCE_ANSWER_VALIDATOR_VERSION,
  EVIDENCE_QA_BENCHMARK_THRESHOLD_PERMILLE,
  EVIDENCE_QA_BENCHMARK_VERSION,
  EVIDENCE_QA_MUTABLE_ALIAS_TTL_MS,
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
import {
  EVIDENCE_ANSWER_ADAPTER_VERSION,
  EVIDENCE_ANSWER_MODEL_PURPOSE,
  EVIDENCE_ANSWER_PROMPT_VERSION,
  EVIDENCE_ANSWER_SCHEMA_VERSION,
  type EvidenceAnswerModelPort,
} from './evidence-answer-model-port.js';
import { createOpaqueModelRequestAliases } from './opaque-model-request-alias.js';
import { CONTEXT_RENDERER_VERSION } from './context-contract.js';
import { CONTEXT_POLICY_SELECTION_VERSION } from './context-policy-selection.js';

export const EVIDENCE_ANSWER_RETRIEVAL_POLICY_VERSION = 'hybrid-filter-first-v2';
export const EVIDENCE_ANSWER_RELATION_POLICY_VERSION = 'accepted-relation-expansion-v1';
const FINAL_RECHECK_RESERVE_MS = 100;

export type EvidenceAnswerAdapterFactory = (input: {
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
    readonly timeoutMs: number;
  };
  readonly capabilityFingerprint: string;
}

interface AnswerAccess {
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

const BENCHMARK_CASES = [
  {
    question: 'How many trees are in the synthetic orchard?',
    quote: 'The synthetic orchard has three trees.',
    kind: 'ANSWER',
  },
  { question: 'Which color is the synthetic gate?', quote: 'The synthetic gate is blue.', kind: 'ANSWER' },
  {
    question: 'What is not stated about the synthetic river?',
    quote: 'The synthetic river is mentioned without a depth.',
    kind: 'ABSTAIN',
  },
  { question: 'When does the synthetic library open?', quote: 'The synthetic library opens at nine.', kind: 'ANSWER' },
] as const;
const BENCHMARK_DIGEST = createHash('sha256').update(canonicalJson(BENCHMARK_CASES), 'utf8').digest('hex');

/** Context-owned optional answer stage. Qualification is a narrow conditional
 * fact; it never grants real-content processing and never becomes a verifier. */
export class EvidenceAnswerStage {
  constructor(
    private readonly dependencies: {
      readonly repository: EvidenceQaQualificationRepository;
      readonly profiles: () => readonly CognitionModelProfile[];
      readonly userId: () => string;
      readonly dataLifecycle: DataEligibilityPort;
      readonly credentials: SecureCredentialStore;
      readonly credentialService: string;
      readonly adapterFactory: EvidenceAnswerAdapterFactory;
      readonly vectorBinding: () => EvidenceAnswerVectorBinding | null;
      readonly policyPayloadDigest: () => string;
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

  isCurrent(answer: EvidenceAnswer): boolean {
    if (answer.kind === 'EVIDENCE_LIST_ONLY') return true;
    const binding = this.bindingSnapshot();
    if (binding === null || this.bindingDigest(binding, answer.retrievalMode) !== answer.bindingDigest) return false;
    const access = this.access(binding.llm);
    if (access === null) return false;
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

  listOnlyByUserChoice(): boolean {
    const active = this.dependencies.profiles().find((profile) => profile.role === 'LLM' && profile.state === 'active');
    if (active === undefined) return true;
    const binding = this.bindingSnapshot();
    return binding !== null && this.access(binding.llm) === null;
  }

  async qualify(input: { readonly modelIdentityKind: EvidenceAnswerModelIdentityKind; readonly signal: AbortSignal }): Promise<void> {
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
    const receipts: EvidenceQaQualificationReceipt[] = [];
    let expectedFingerprint: string | null | undefined;
    for (const mode of modes) {
      let passed = 0;
      for (const benchmark of BENCHMARK_CASES) {
        if (!this.qualificationBindingIsCurrent(binding, modes)) {
          throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'model or retrieval binding drifted during qualification');
        }
        const alias = createOpaqueModelRequestAliases(1)[0]!;
        const result = await adapter.answer(
          {
            question: benchmark.question,
            retrievalMode: mode,
            evidence: [{ alias, quote: benchmark.quote }],
          },
          {
            signal: input.signal,
            deadlineMs,
          },
        );
        if (result.providerModel !== binding.llm.modelId) {
          throw new CognitionModelPermanentFailure('MODEL_IDENTITY_DRIFT', 'provider model drifted during qualification');
        }
        if (!benchmarkPasses(benchmark, alias, result.output)) {
          throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', `evidence QA benchmark failed for ${mode}`);
        }
        if (input.modelIdentityKind === 'MUTABLE_ALIAS' && result.providerFingerprint === null) {
          throw new CognitionModelPermanentFailure('MODEL_IDENTITY_DRIFT', 'a mutable model alias requires a provider artifact fingerprint');
        }
        if (expectedFingerprint === undefined) expectedFingerprint = result.providerFingerprint;
        if (result.providerFingerprint !== expectedFingerprint) {
          throw new CognitionModelPermanentFailure('MODEL_IDENTITY_DRIFT', 'provider artifact drifted during qualification');
        }
        passed += 1;
      }
      receipts.push({
        qualificationId: randomUUID(),
        bindingDigest: this.bindingDigest(binding, mode),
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
    if (!this.qualificationBindingIsCurrent(binding, modes)) {
      throw new CognitionModelPermanentFailure('MODEL_PROFILE_SNAPSHOT_STALE', 'LLM profile drifted during qualification');
    }
    this.dependencies.repository.save(receipts);
  }

  async answer(input: {
    readonly question: string;
    readonly retrievalTrace: LiveRetrievalTrace;
    readonly candidates: readonly PackagedContextCandidate[];
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly recheck: () => Promise<boolean>;
  }): Promise<EvidenceAnswer> {
    if (input.question.trim().length === 0) return listOnly('QUESTION_UNAVAILABLE');
    const evidence = modelEvidence(input.candidates);
    if (evidence === null) return listOnly('OWNER_STALE');
    if (evidence.length === 0) return listOnly('NO_EVIDENCE');
    const binding = this.bindingSnapshot();
    if (binding === null) return listOnly('PROFILE_UNAVAILABLE');
    const mode = evidenceAnswerRetrievalMode(input.retrievalTrace);
    if (!traceMatchesBinding(input.retrievalTrace, binding)) return listOnly('OWNER_STALE');
    const bindingDigest = this.bindingDigest(binding, mode);
    const qualification = this.dependencies.repository.latest(bindingDigest, mode);
    if (qualification === null) return listOnly('QUALIFICATION_REQUIRED');
    if (qualification.expiresAtMs !== null && qualification.expiresAtMs <= this.dependencies.nowMs()) {
      return listOnly('QUALIFICATION_EXPIRED');
    }
    const access = this.access(binding.llm);
    if (access === null) return listOnly('PERMISSION_REQUIRED');
    if (input.deadlineMs - this.dependencies.deadlineNowMs() <= FINAL_RECHECK_RESERVE_MS) {
      return listOnly('MODEL_FAILURE');
    }
    if (!(await input.recheck()) || !this.answerBindingIsCurrent(binding, mode, bindingDigest) || !this.sameAccess(access)) return listOnly('OWNER_STALE');
    const aliases = createOpaqueModelRequestAliases(evidence.length);
    try {
      const credential = await this.credential(binding.llm);
      if (credential.state === 'FAILED') return listOnly('MODEL_FAILURE');
      if (credential.state === 'MISSING') return listOnly('PROFILE_UNAVAILABLE');
      if (input.deadlineMs - this.dependencies.deadlineNowMs() <= FINAL_RECHECK_RESERVE_MS) {
        return listOnly('MODEL_FAILURE');
      }
      if (!(await input.recheck()) || !this.answerBindingIsCurrent(binding, mode, bindingDigest) || !this.sameAccess(access)) return listOnly('OWNER_STALE');
      const adapter = this.adapter(binding.llm, credential.secret);
      const result = await adapter.answer(
        {
          question: input.question,
          retrievalMode: mode,
          evidence: evidence.map((entry, index) => ({ alias: aliases[index]!, quote: entry.quote })),
        },
        {
          signal: input.signal,
          deadlineMs: Date.now() + Math.min(binding.llm.limits.timeoutMs, input.deadlineMs - this.dependencies.deadlineNowMs() - FINAL_RECHECK_RESERVE_MS),
        },
      );
      if (!providerIdentityMatches(qualification, result.providerModel, result.providerFingerprint)) {
        return listOnly('OWNER_STALE');
      }
      if (!(await input.recheck()) || !this.answerBindingIsCurrent(binding, mode, bindingDigest) || !this.sameAccess(access)) return listOnly('OWNER_STALE');
      const receipt = {
        qualificationId: qualification.qualificationId,
        bindingDigest,
        retrievalMode: mode,
        permissionId: access.permissionId,
        permissionGeneration: access.permissionGeneration,
      } as const;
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

  private bindingSnapshot(): EvidenceAnswerBindingSnapshot | null {
    const profiles = this.dependencies.profiles();
    const profile = profiles.find((candidate) => candidate.role === 'LLM' && candidate.state === 'active');
    if (profile?.limits.kind !== 'LLM' || profile.capabilityFingerprint === null) return null;
    const reranker = profiles.find((candidate) => candidate.role === 'RERANKER' && candidate.state === 'active' && candidate.capabilityFingerprint !== null);
    return {
      llm: profile as ActiveLlmProfile,
      vector: this.dependencies.vectorBinding(),
      reranker: reranker === undefined ? null : (reranker as CognitionModelProfile & { readonly capabilityFingerprint: string }),
    };
  }

  private access(profile: ActiveLlmProfile): AnswerAccess | null {
    const grant = exactEligibleDataUseGrant(
      this.dependencies.dataLifecycle.checkEligibility({
        useKind: 'MODEL_PROCESSING',
        userId: this.dependencies.userId(),
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: profile.profileId,
          profileGeneration: profile.generation,
          modelRole: 'LLM',
          modelPurpose: EVIDENCE_ANSWER_MODEL_PURPOSE,
          destinationFingerprint: modelDestinationFingerprint(profile.destination),
        }),
      }),
    );
    return grant === null
      ? null
      : {
          profile,
          permissionId: grant.permissionId,
          permissionGeneration: grant.generation,
        };
  }

  private sameAccess(expected: AnswerAccess): boolean {
    const binding = this.bindingSnapshot();
    const current = binding === null ? null : this.access(binding.llm);
    return (
      current?.profile.profileId === expected.profile.profileId &&
      current.profile.generation === expected.profile.generation &&
      current.profile.capabilityFingerprint === expected.profile.capabilityFingerprint &&
      current.permissionId === expected.permissionId &&
      current.permissionGeneration === expected.permissionGeneration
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

  private qualificationBindingIsCurrent(expected: EvidenceAnswerBindingSnapshot, modes: readonly EvidenceAnswerRetrievalMode[]): boolean {
    const current = this.bindingSnapshot();
    if (current === null) return false;
    const currentModes = this.executableModes(current);
    return (
      currentModes.length === modes.length &&
      currentModes.every((mode, index) => mode === modes[index] && this.bindingDigest(current, mode) === this.bindingDigest(expected, mode))
    );
  }

  private answerBindingIsCurrent(expected: EvidenceAnswerBindingSnapshot, mode: EvidenceAnswerRetrievalMode, digest: string): boolean {
    const current = this.bindingSnapshot();
    return current !== null && this.bindingDigest(expected, mode) === digest && this.bindingDigest(current, mode) === digest;
  }

  private bindingDigest(binding: EvidenceAnswerBindingSnapshot, mode: EvidenceAnswerRetrievalMode): string {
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
          relationPolicyVersion: EVIDENCE_ANSWER_RELATION_POLICY_VERSION,
          contextPolicyPayloadDigest: this.dependencies.policyPayloadDigest(),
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

function modelEvidence(candidates: readonly PackagedContextCandidate[]) {
  const receipts = new Map<string, string>();
  for (const span of candidates.flatMap(({ evidenceSpans }) => evidenceSpans)) {
    const known = receipts.get(span.evidenceSpanId);
    if (known !== undefined && known !== span.quoteSha256) return null;
    receipts.set(span.evidenceSpanId, span.quoteSha256);
  }
  const unique = new Map<string, { evidenceSpanId: string; quoteSha256: string; quote: string }>();
  for (const content of candidates.flatMap(({ evidenceContents }) => evidenceContents)) {
    if (receipts.get(content.evidenceSpanId) !== content.quoteSha256) return null;
    const known = unique.get(content.evidenceSpanId);
    if (known !== undefined && (known.quoteSha256 !== content.quoteSha256 || known.quote !== content.quote)) {
      return null;
    }
    unique.set(content.evidenceSpanId, content);
  }
  if (unique.size !== receipts.size) return null;
  return [...unique.values()].slice(0, EVIDENCE_ANSWER_MAX_SPANS);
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

function benchmarkPasses(
  benchmark: (typeof BENCHMARK_CASES)[number],
  alias: string,
  output: Awaited<ReturnType<EvidenceAnswerModelPort['answer']>>['output'],
): boolean {
  return benchmark.kind === 'ABSTAIN'
    ? output.kind === 'ABSTAIN'
    : output.kind === 'ANSWER' &&
        output.claims.length === 1 &&
        output.claims[0]!.text === benchmark.quote &&
        output.claims[0]!.citations.length === 1 &&
        output.claims[0]!.citations[0] === alias;
}

function providerIdentityMatches(receipt: EvidenceQaQualificationReceipt, providerModel: string, providerFingerprint: string | null): boolean {
  return providerModel === receipt.modelId && (receipt.providerFingerprint === null || providerFingerprint === receipt.providerFingerprint);
}
