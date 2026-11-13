import { createHash } from 'node:crypto';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import { canonicalJson } from '../../support/canonical-json.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import type { CognitionReadPort, CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import {
  CognitionModelCallAborted,
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
  type ModelAttemptObserver,
} from '../cognition/cognition-model-port.js';
import { type DataEligibilityPort, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { freezeModelInputPermissions, type ModelInputPermission, modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import type { CognitionModelProfile } from '../user-control/user-control-contract.js';
import {
  type ContextCandidateSelection,
  type PreRerankCandidateSelection,
  type RetrievalRerankReceipt,
  type RetrievalRerankState,
} from './context-contract.js';
import { ContextDeadlineExceeded, ContextSelectionUnavailable } from './context-errors.js';
import { contextModelPermissionFence } from './context-model-permission-fence.js';
import { createOpaqueModelRequestAliases } from './opaque-model-request-alias.js';
import { RERANK_MODEL_PURPOSE, type RerankerModelPort } from './reranker-model-port.js';

const FINAL_RECHECK_RESERVE_MS = 100;

export type RerankerAdapterFactory = (input: {
  endpointUrl: string;
  modelId: string;
  credentialSecret: string | null;
  destination: CognitionModelProfile['destination'];
}) => RerankerModelPort;

type ActiveRerankerProfile = CognitionModelProfile & {
  readonly limits: {
    readonly kind: 'RERANKER';
    readonly candidateLimit: number;
    readonly timeoutMs: number;
  };
  readonly capabilityFingerprint: string;
};

interface RerankAccess {
  readonly inputPermissions: readonly ModelInputPermission[];
  readonly profile: ActiveRerankerProfile;
  readonly permissionId: string;
  readonly permissionGeneration: number;
}

/** Optional remote child of the one Context-owned retrieval selector. It can
 * reorder only the exact eligible cut and never owns eligibility or another
 * ranking path. Every canonical identity and InputCut hash remains local. */
export class RerankerStage {
  constructor(
    private readonly dependencies: {
      readonly cognition: CognitionReadPort;
      readonly dataLifecycle: DataEligibilityPort;
      readonly profiles: () => readonly CognitionModelProfile[];
      readonly userId: () => string;
      readonly credentials: SecureCredentialStore;
      readonly credentialService: string;
      readonly adapterFactory: RerankerAdapterFactory;
      readonly deadlineNowMs: () => number;
      readonly wallNowMs: () => number;
      readonly sourceAllowed?: (sourceId: string) => boolean;
    },
  ) {}

  skip(selection: PreRerankCandidateSelection): ContextCandidateSelection {
    return this.preserveLocalOrder(selection, 'DISABLED_POLICY');
  }

  async rerank(input: {
    readonly selection: PreRerankCandidateSelection;
    readonly queryText: string;
    readonly sourceIds?: readonly string[];
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly purpose?: 'EVOLUTION_EVALUATION';
    readonly attempt?: ModelAttemptObserver;
    readonly recheckEligibility: () => Promise<boolean>;
  }): Promise<ContextCandidateSelection> {
    if (input.purpose === 'EVOLUTION_EVALUATION' && input.attempt === undefined) throw new Error('EVOLUTION_ATTEMPT_REQUIRED');
    const protectedRefs = input.selection.candidateRefs.slice(0, input.selection.protectedCount);
    const ordinaryRefs = input.selection.candidateRefs.slice(input.selection.protectedCount);
    if (ordinaryRefs.length === 0) {
      return this.preserveLocalOrder(input.selection, 'NOT_USED_NO_CANDIDATES');
    }
    if (ordinaryRefs.length === 1) return this.skip(input.selection);
    if (input.queryText.trim().length === 0) {
      return this.preserveLocalOrder(input.selection, 'NOT_USED_EMPTY_QUERY');
    }
    const profile = this.profile();
    if (profile === null) return this.preserveLocalOrder(input.selection, 'DISABLED_PROFILE');
    const purpose = input.purpose ?? RERANK_MODEL_PURPOSE;
    if (input.deadlineMs - this.dependencies.deadlineNowMs() <= FINAL_RECHECK_RESERVE_MS) {
      return this.preserveLocalOrder(input.selection, 'DISABLED_DEADLINE');
    }
    const refs = ordinaryRefs.slice(0, profile.limits.candidateLimit);
    if (refs.length < 2) return this.skip(input.selection);
    const candidates = this.readExactCut(refs);
    if (candidates === null) return this.preserveLocalOrder(input.selection, 'DISABLED_STALE');
    if (candidates.some(({ provenanceHealth }) => provenanceHealth !== 'HEALTHY')) {
      return this.preserveLocalOrder(input.selection, 'DISABLED_PROVENANCE');
    }
    const sourceIds = [...new Set([...(input.sourceIds ?? []), ...candidates.flatMap((candidate) => candidate.sourceIds)])];
    const access = this.access(profile, purpose, sourceIds);
    if (access === null) return this.preserveLocalOrder(input.selection, 'DISABLED_PERMISSION');
    const candidateDigest = digestCandidateCut(input.selection, candidates);
    let credentialSecret: string | null;
    try {
      credentialSecret =
        profile.credentialRef === null ? null : await this.dependencies.credentials.read(this.dependencies.credentialService, profile.credentialRef);
    } catch {
      return this.preserveLocalOrder(input.selection, 'DISABLED_FAILURE');
    }
    if (profile.credentialRef !== null && credentialSecret === null) {
      return this.preserveLocalOrder(input.selection, 'DISABLED_STALE');
    }
    if (!this.sameAccess(access) || !this.sameCut(refs, candidateDigest, input.selection)) {
      return this.preserveLocalOrder(input.selection, 'DISABLED_STALE');
    }
    const preEgress = await this.recheck(input.recheckEligibility);
    if (preEgress !== 'CURRENT') return this.preserveLocalOrder(input.selection, preEgress);
    if (!this.sameAccess(access) || !this.sameCut(refs, candidateDigest, input.selection)) {
      return this.preserveLocalOrder(input.selection, 'DISABLED_STALE');
    }
    const remainingMs = input.deadlineMs - this.dependencies.deadlineNowMs();
    if (remainingMs <= FINAL_RECHECK_RESERVE_MS) {
      return this.preserveLocalOrder(input.selection, 'DISABLED_DEADLINE');
    }
    const receipt: RetrievalRerankReceipt = {
      profileId: profile.profileId,
      profileGeneration: profile.generation,
      permissionId: access.permissionId,
      permissionGeneration: access.permissionGeneration,
      destinationFingerprint: modelDestinationFingerprint(profile.destination),
      capabilityFingerprint: profile.capabilityFingerprint,
      candidateDigest,
      inputPermissions: access.inputPermissions,
    };
    let aliases: readonly string[];
    try {
      input.attempt?.bindProfile?.({
        role: 'RERANKER',
        profileId: profile.profileId,
        profileGeneration: profile.generation,
        destinationFingerprint: receipt.destinationFingerprint,
        permissionId: access.permissionId,
        permissionGeneration: access.permissionGeneration,
        inputPermissions: access.inputPermissions,
      });
      aliases = createOpaqueModelRequestAliases(candidates.length);
      const order = await this.dependencies
        .adapterFactory({
          endpointUrl: profile.endpointUrl,
          modelId: profile.modelId,
          credentialSecret,
          destination: profile.destination,
        })
        .rerank(
          {
            query: input.queryText,
            candidates: candidates.map((candidate, index) => ({
              alias: aliases[index]!,
              text: candidate.statement,
            })),
          },
          {
            signal: input.signal,
            deadlineMs: this.dependencies.wallNowMs() + Math.min(profile.limits.timeoutMs, remainingMs - FINAL_RECHECK_RESERVE_MS),
            attempt: contextModelPermissionFence(input.attempt, () => this.sameAccess(access) && this.sameCut(refs, candidateDigest, input.selection)),
          },
        );
      const postEgress = await this.recheck(input.recheckEligibility);
      if (postEgress !== 'CURRENT') {
        return this.preserveLocalOrder(input.selection, postEgress, candidates.length);
      }
      if (!this.sameAccess(access) || !this.sameCut(refs, candidateDigest, input.selection)) {
        return this.preserveLocalOrder(input.selection, 'DISABLED_STALE', candidates.length);
      }
      const byAlias = new Map(aliases.map((alias, index) => [alias, refs[index]!]));
      const reranked = order.map((alias) => byAlias.get(alias)!);
      return {
        ...input.selection,
        candidateRefs: [...protectedRefs, ...reranked, ...ordinaryRefs.slice(refs.length)],
        retrievalTrace: {
          ...input.selection.retrievalTrace,
          rerankCandidateCount: candidates.length,
          rerankState: 'USED',
          rerankReceipt: receipt,
        },
      };
    } catch (error) {
      if (error instanceof CognitionModelCallAborted || error instanceof CognitionModelPermanentFailure || error instanceof CognitionModelTransientFailure) {
        return this.preserveLocalOrder(input.selection, 'DISABLED_FAILURE', candidates.length);
      }
      throw error;
    }
  }

  private profile(): ActiveRerankerProfile | null {
    const profile = this.dependencies.profiles().find((candidate) => candidate.role === 'RERANKER' && candidate.state === 'active');
    return profile?.limits.kind === 'RERANKER' && profile.capabilityFingerprint !== null ? (profile as ActiveRerankerProfile) : null;
  }

  private access(profile: ActiveRerankerProfile, purpose: 'RERANK' | 'EVOLUTION_EVALUATION', sourceIds: readonly string[]): RerankAccess | null {
    const permissions = freezeModelInputPermissions(
      this.dependencies.dataLifecycle,
      this.dependencies.userId(),
      exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: 'RERANKER',
        modelPurpose: purpose,
        destinationFingerprint: modelDestinationFingerprint(profile.destination),
      }),
      sourceIds,
    );
    if (permissions === null || !sourceIds.every((id) => this.dependencies.sourceAllowed?.(id) !== false)) return null;
    return { profile, permissionId: permissions[0]!.permissionId, permissionGeneration: permissions[0]!.permissionGeneration, inputPermissions: permissions };
  }

  private sameAccess(expected: RerankAccess): boolean {
    const profile = this.profile();
    const current = profile;
    return (
      current?.profileId === expected.profile.profileId &&
      current.generation === expected.profile.generation &&
      current.capabilityFingerprint === expected.profile.capabilityFingerprint &&
      modelInputPermissionsCurrent(this.dependencies.dataLifecycle, this.dependencies.userId(), expected.inputPermissions) &&
      expected.inputPermissions.every(
        (ref) => ref.permissionScope.source.mode === 'ANY' || this.dependencies.sourceAllowed?.(ref.permissionScope.source.value) !== false,
      )
    );
  }

  private readExactCut(refs: PreRerankCandidateSelection['candidateRefs']): readonly CurrentCognitionRevision[] | null {
    const current = this.dependencies.cognition.readCurrent(refs.map(({ revisionId }) => revisionId));
    const byRevision = new Map(current.map((candidate) => [candidate.revisionId, candidate]));
    const ordered = refs.map(({ revisionId, cognitionId }) => {
      const candidate = byRevision.get(revisionId);
      return candidate?.cognitionId === cognitionId ? candidate : null;
    });
    return ordered.some((candidate) => candidate === null) ? null : (ordered as readonly CurrentCognitionRevision[]);
  }

  private sameCut(refs: PreRerankCandidateSelection['candidateRefs'], expectedDigest: string, selection: PreRerankCandidateSelection): boolean {
    const current = this.readExactCut(refs);
    return (
      current !== null && current.every(({ provenanceHealth }) => provenanceHealth === 'HEALTHY') && digestCandidateCut(selection, current) === expectedDigest
    );
  }

  private preserveLocalOrder(
    selection: PreRerankCandidateSelection,
    state: Exclude<RetrievalRerankState, 'USED' | 'UNAVAILABLE_HISTORICAL'>,
    candidateCount = 0,
  ): ContextCandidateSelection {
    return {
      ...selection,
      retrievalTrace: {
        ...selection.retrievalTrace,
        rerankCandidateCount: candidateCount,
        rerankState: state,
        rerankReceipt: null,
      },
    };
  }

  private async recheck(operation: () => Promise<boolean>): Promise<'CURRENT' | 'DISABLED_STALE' | 'DISABLED_DEADLINE' | 'DISABLED_FAILURE'> {
    try {
      return (await operation()) ? 'CURRENT' : 'DISABLED_STALE';
    } catch (error) {
      if (error instanceof ContextDeadlineExceeded) return 'DISABLED_DEADLINE';
      if (error instanceof ContextSelectionUnavailable) return 'DISABLED_FAILURE';
      throw error;
    }
  }
}

function digestCandidateCut(selection: PreRerankCandidateSelection, candidates: readonly CurrentCognitionRevision[]): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        cognitionWatermark: selection.cognitionWatermark,
        contextWatermark: selection.contextWatermark,
        deletionGeneration: selection.retrievalTrace.deletionGeneration,
        candidates: candidates.map((candidate) => ({
          cognitionId: candidate.cognitionId,
          revisionId: candidate.revisionId,
          statementSha256: createHash('sha256').update(candidate.statement, 'utf8').digest('hex'),
          provenanceHealth: candidate.provenanceHealth,
          sourceIds: [...candidate.sourceIds].sort(),
        })),
      }),
      'utf8',
    )
    .digest('hex');
}
