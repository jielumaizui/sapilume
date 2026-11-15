import { createHash, randomUUID } from 'node:crypto';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { TavilySearchAdapter } from '../adapters/external-search/tavily-search-adapter.js';
import type { SqliteSourceExternalSearchRepository } from '../adapters/sqlite/source-external-search-repository.js';
import { SecureCredentialAlreadyExists, type SecureCredentialStore } from '../platform/platform-adapter.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import { ExternalSearchProfileOwner } from '../modules/user-control/external-search-profile.js';
import {
  ExternalSearchProfileSchema,
  SaveExternalSearchProfileSchema,
  TAVILY_SEARCH_DESTINATION_FINGERPRINT,
  type ExternalSearchProfile,
  type SaveExternalSearchProfile,
} from '../modules/user-control/external-search-profile-contract.js';

export const TAVILY_CREDENTIAL_SERVICE = 'sapilume.tavily-search-v1';

export class ExternalSearchProfileSaveCleanupFailed extends AggregateError {
  readonly code = 'EXTERNAL_SEARCH_PROFILE_SAVE_CLEANUP_FAILED';

  constructor(
    primaryError: unknown,
    cleanupErrors: readonly unknown[],
    readonly cleanup: readonly { readonly credentialRef: string; readonly cleanupRecord: 'RECORDED' | 'NOT_RECORDED' }[],
  ) {
    super([primaryError, ...cleanupErrors], 'EXTERNAL_SEARCH_PROFILE_SAVE_CLEANUP_FAILED', { cause: primaryError });
    this.name = 'ExternalSearchProfileSaveCleanupFailed';
  }
}

/** UserControl profile command; native credential effects are outside the SQLite transaction. */
export class ExternalSearchProfileCommand {
  constructor(
    private readonly dependencies: {
      readonly owner: ExternalSearchProfileOwner;
      readonly credentials: SecureCredentialStore;
      readonly usage: Pick<TavilySearchAdapter, 'remainingPlanCredits'>;
      readonly operations: Pick<SqliteSourceExternalSearchRepository, 'cancelQueuedAndReserved' | 'readAllowance' | 'recordAllowance' | 'resumeQuotaWait'>;
      readonly userControl: UserControl;
      readonly transact: <T>(work: () => T) => T;
      readonly restoreEpoch: () => number;
    },
  ) {}

  read(): ExternalSearchProfile | null {
    const profile = this.dependencies.owner.read();
    if (profile === null) return null;
    const currentEpoch = profile.restoreEpoch === this.dependencies.restoreEpoch();
    return {
      ...profile,
      confirmedCreditAllowance: currentEpoch ? this.dependencies.operations.readAllowance(this.dependencies.userControl.getState().userId, profile) : null,
      enabled: profile.enabled && currentEpoch,
      credentialSlots: profile.credentialSlots.map((slot) => ({
        ...slot,
        status:
          currentEpoch && this.dependencies.credentials.isPresent?.(TAVILY_CREDENTIAL_SERVICE, slot.credentialRef) === true
            ? ('READY' as const)
            : ('NEEDS_REBIND' as const),
      })),
    };
  }

  async save(input: SaveExternalSearchProfile): Promise<ExternalSearchProfile> {
    const command = SaveExternalSearchProfileSchema.parse(input);
    const previous = this.dependencies.owner.read();
    const restoreEpoch = this.dependencies.restoreEpoch();
    if ((previous?.generation ?? 0) !== command.expectedGeneration) throw new Error('EXTERNAL_SEARCH_PROFILE_STALE');
    if (command.credentialSlots.some((slot, index) => slot.ordinal !== index + 1)) throw new Error('EXTERNAL_SEARCH_SLOTS_INVALID');
    const profileId = previous?.profileId ?? randomUUID();
    const oldRefs = new Set(previous?.credentialSlots.map((slot) => slot.credentialRef) ?? []);
    const slots: ExternalSearchProfile['credentialSlots'] = [];
    const plannedCredentials: { credentialRef: string; secret: string }[] = [];
    const plannedRefs = new Set(oldRefs);
    for (const slot of command.credentialSlots) {
      if (slot.credential.action === 'keep') {
        if (previous?.restoreEpoch !== restoreEpoch) throw new Error('EXTERNAL_SEARCH_CREDENTIAL_REBIND_REQUIRED');
        const old = previous?.credentialSlots[slot.ordinal - 1];
        if (old === undefined) throw new Error('EXTERNAL_SEARCH_CREDENTIAL_UNKNOWN');
        slots.push({
          ordinal: slot.ordinal,
          credentialRef: old.credentialRef,
          quotaPoolRef: slot.quotaPoolRef,
          status: this.dependencies.credentials.isPresent?.(TAVILY_CREDENTIAL_SERVICE, old.credentialRef) === true ? 'READY' : 'NEEDS_REBIND',
        });
      } else {
        const credentialRef = `tavily-${profileId}-${randomUUID()}`;
        if (plannedRefs.has(credentialRef)) throw new SecureCredentialAlreadyExists();
        plannedRefs.add(credentialRef);
        plannedCredentials.push({ credentialRef, secret: slot.credential.secret });
        slots.push({ ordinal: slot.ordinal, credentialRef, quotaPoolRef: slot.quotaPoolRef, status: 'READY' });
      }
    }
    const validatedProfile = ExternalSearchProfileSchema.parse({
      profileId,
      generation: command.expectedGeneration + 1,
      restoreEpoch,
      enabled: command.enabled,
      providerAdapterId: 'TAVILY_SEARCH_V1',
      destinationFingerprint: TAVILY_SEARCH_DESTINATION_FINGERPRINT,
      searchDepth: 'BASIC',
      topic: 'GENERAL',
      fetchEgressClass: command.fetchEgressClass,
      resultHostAllowlist: command.resultHostAllowlist,
      redirectPolicy: 'SAME_ORIGIN_ONLY',
      credentialSlots: slots,
      confirmedCreditAllowance: null,
      automaticSearchDailyLimit: 20,
      automaticSearchMonthlyCreditLimit: 600,
      totalSearchDailyLimit: 25,
      totalSearchMonthlyCreditLimit: 800,
      monthlyReserveCreditFloor: 200,
      maxProviderSendIntents: 2,
      maxSemanticRounds: 2,
      maxResultsPerRound: 5,
      maxFetches: 5,
      fetchRequestDailyLimit: 25,
      byteDailyLimit: 50 * 1024 * 1024,
      knownCostDailyLimitUsd: 0,
      allowUnknownCost: false,
      updatedAtMs: Date.now(),
    });
    const attemptedRefs: string[] = [];
    try {
      for (const credential of plannedCredentials) {
        // Native create may write before verification rejects; only explicit duplicates are not ours.
        attemptedRefs.push(credential.credentialRef);
        try {
          await this.dependencies.credentials.create(TAVILY_CREDENTIAL_SERVICE, credential.credentialRef, credential.secret);
        } catch (error) {
          if (error instanceof SecureCredentialAlreadyExists) attemptedRefs.pop();
          throw error;
        }
      }
      const nowMs = Date.now();
      const profile = { ...validatedProfile, updatedAtMs: nowMs };
      const retainedRefs = new Set(slots.map((slot) => slot.credentialRef));
      const cleanup = [...oldRefs]
        .filter((ref) => !retainedRefs.has(ref))
        .map((account) => ({
          cleanupId: randomUUID(),
          service: TAVILY_CREDENTIAL_SERVICE,
          account,
          ownerId: profileId,
          createdAtMs: nowMs,
        }));
      const saved = this.dependencies.transact(() => {
        const current = this.dependencies.owner.read();
        if ((current?.generation ?? 0) !== command.expectedGeneration || this.dependencies.restoreEpoch() !== restoreEpoch)
          throw new Error('EXTERNAL_SEARCH_PROFILE_STALE');
        this.dependencies.owner.save(profile, command.expectedGeneration);
        this.dependencies.operations.cancelQueuedAndReserved('PROFILE_CHANGED', nowMs);
        for (const item of cleanup) this.dependencies.userControl.enqueueCredentialCleanup(item);
        return profile;
      });
      for (const item of cleanup) {
        try {
          await this.dependencies.credentials.delete(item.service, item.account);
          this.dependencies.userControl.completeCredentialCleanup(item.cleanupId);
        } catch {
          // Durable UserControl cleanup owns the retry; the committed profile remains authoritative.
        }
      }
      return saved;
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      const cleanup: { credentialRef: string; cleanupRecord: 'RECORDED' | 'NOT_RECORDED' }[] = [];
      for (const account of attemptedRefs) {
        try {
          await this.dependencies.credentials.delete(TAVILY_CREDENTIAL_SERVICE, account);
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
          let cleanupRecord: 'RECORDED' | 'NOT_RECORDED' = 'NOT_RECORDED';
          try {
            this.dependencies.userControl.enqueueCredentialCleanup({
              cleanupId: randomUUID(),
              service: TAVILY_CREDENTIAL_SERVICE,
              account,
              ownerId: profileId,
              createdAtMs: Date.now(),
            });
            // The existing queue deduplicates by service/account; this does not promise a new retry.
            cleanupRecord = 'RECORDED';
          } catch (enqueueError) {
            cleanupErrors.push(enqueueError);
          }
          cleanup.push({ credentialRef: account, cleanupRecord });
        }
      }
      if (cleanupErrors.length > 0) throw new ExternalSearchProfileSaveCleanupFailed(error, cleanupErrors, cleanup);
      throw error;
    }
  }

  async refreshAllowance(expectedGeneration: number, signal: AbortSignal): Promise<ExternalSearchProfile> {
    const profile = this.read();
    if (profile === null || profile.generation !== expectedGeneration) throw new Error('EXTERNAL_SEARCH_PROFILE_STALE');
    const usageByPool = new Map<string, { remainingCredits: number; currentPlan: string }>();
    for (const slot of profile.credentialSlots) {
      if (slot.status !== 'READY') throw new Error('EXTERNAL_SEARCH_CREDENTIAL_REBIND_REQUIRED');
      const credential = await this.dependencies.credentials.read(TAVILY_CREDENTIAL_SERVICE, slot.credentialRef);
      if (credential === null) throw new Error('EXTERNAL_SEARCH_CREDENTIAL_REBIND_REQUIRED');
      const usage = await this.dependencies.usage.remainingPlanCredits(credential, signal);
      const previous = usageByPool.get(slot.quotaPoolRef);
      if (previous !== undefined && previous.currentPlan !== usage.currentPlan) throw new Error('EXTERNAL_SEARCH_POOL_UNVERIFIED');
      usageByPool.set(slot.quotaPoolRef, {
        remainingCredits: Math.min(previous?.remainingCredits ?? usage.remainingCredits, usage.remainingCredits),
        currentPlan: usage.currentPlan,
      });
    }
    const observedAtMs = Date.now();
    const pools = [...usageByPool].map(([quotaPoolRef, usage]) => ({
      quotaPoolRef,
      remainingCredits: usage.remainingCredits,
      resetAtMs: null,
    }));
    const contractDigest = createHash('sha256')
      .update(canonicalJsonScj1({ provider: 'TAVILY_USAGE_V1', usageByPool: [...usageByPool] }))
      .digest('hex');
    return this.dependencies.transact(() => {
      const current = this.dependencies.owner.read();
      if (current?.generation !== expectedGeneration || current.restoreEpoch !== this.dependencies.restoreEpoch())
        throw new Error('EXTERNAL_SEARCH_PROFILE_STALE');
      this.dependencies.operations.recordAllowance(this.dependencies.userControl.getState().userId, current, {
        observedAtMs,
        contractDigest,
        pools,
      });
      const refreshed = this.read()!;
      this.dependencies.operations.resumeQuotaWait(this.dependencies.userControl.getState().userId, refreshed, observedAtMs);
      return refreshed;
    });
  }
}
