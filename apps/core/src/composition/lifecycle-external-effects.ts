import type { NativeUnlinkIntent } from '@sapilume/agent-connector-bridge/secure-native-files';
import type { HermesResetInstance } from '../adapters/hermes/hermes-cli.js';
import { LIFECYCLE_EXTERNAL_EFFECT_KINDS } from './installation-external-effect-kinds.js';

export { LIFECYCLE_EXTERNAL_EFFECT_KINDS } from './installation-external-effect-kinds.js';

import type { InstallationLifecyclePayload } from './installation-lifecycle-contract.js';

export type LifecycleExternalEffect = InstallationLifecyclePayload['coordinatorPayload']['externalEffects'][number];

export interface LifecycleExternalEffectContext {
  readonly installationId: string;
  /** Exact asset source when operating on an attested executable or archived installation. */
  readonly nativeAssetsSourceRoot?: string;
}

export interface LifecycleExternalEffectRefresh {
  readonly before: LifecycleExternalEffect;
  readonly after: LifecycleExternalEffect;
  readonly beforeState: string;
}

export type LifecycleExternalEffectCleanupState = 'ABSENT' | 'EXACT' | 'PARTIAL_CONFLICT';

export type LifecycleExternalEffectApplyEntry = Readonly<
  { effect: LifecycleExternalEffect } & ({ disposition: 'REGISTER' } | { disposition: 'PRESERVE' } | { disposition: 'REPLACE'; beforeState: string })
>;

export class LifecycleExternalEffectApplyFailed extends Error {
  readonly code = 'LIFECYCLE_EXTERNAL_EFFECT_APPLY_FAILED';

  constructor(
    readonly primaryError: unknown,
    readonly createdEffects: readonly LifecycleExternalEffect[],
    readonly cleanupFailures: readonly unknown[],
  ) {
    super(primaryError instanceof Error ? primaryError.message : String(primaryError), { cause: primaryError });
    this.name = 'LifecycleExternalEffectApplyFailed';
  }
}

export interface HermesResetRegistration {
  readonly kind: 'hermes';
  capture(): Promise<HermesResetInstance | null>;
  retire(instance: HermesResetInstance, operationKey: string): Promise<void>;
}

interface KeyedStringResetRegistration {
  readonly kind: 'codex' | 'openclaw';
  capture(): Promise<string | undefined>;
  retire(instance: string, operationKey: string): Promise<void>;
}

export type NativeResetRegistration = HermesResetRegistration | KeyedStringResetRegistration;
export type CodexResetEffectKind = 'codex-plugin' | 'codex-marketplace';

export function isCodexResetEffect(kind: LifecycleExternalEffect['kind']): kind is CodexResetEffectKind {
  return kind === 'codex-plugin' || kind === 'codex-marketplace';
}

export interface LifecycleExternalEffectNativeOwner {
  readonly kind: LifecycleExternalEffect['kind'];
  /** Computes exact expected bytes/ref without mutating the native profile. */
  plan(context: LifecycleExternalEffectContext): Promise<LifecycleExternalEffect>;
  apply(expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext): Promise<void>;
  captureRefresh?(previous: LifecycleExternalEffect, context: LifecycleExternalEffectContext): Promise<string>;
  applyRefresh?(refresh: LifecycleExternalEffectRefresh, context: LifecycleExternalEffectContext): Promise<void>;
  query(objectRef: string, context: LifecycleExternalEffectContext): Promise<LifecycleExternalEffect | null>;
  /** Distinguishes owned partial residue from absence for exact cleanup. */
  queryCleanupState?(objectRef: string, context: LifecycleExternalEffectContext): Promise<LifecycleExternalEffectCleanupState>;
  captureState?(expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext): Promise<string>;
  restoreState?(expected: LifecycleExternalEffect, beforeState: string, context: LifecycleExternalEffectContext): Promise<void>;
  /** A supporting owner publishes settlement after all of its mutations and CLI processes have finished. */
  remove(expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext, onRemovalSettled?: () => void): Promise<void>;
  /** Only a native implementation that publishes intent inside its actual unlink may expose this. */
  prepareRemovalWithNativeIntent?(expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext): ((intent: NativeUnlinkIntent) => void) | null;
  resetRegistration?(expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext): NativeResetRegistration | null;
  /** Removes one journaled retired effect by its exact native identity without requiring current-version bytes. */
  removeRetired?(expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext): Promise<void>;
}

const invalid = (detail: string): Error => new Error(`LIFECYCLE_EXTERNAL_EFFECT_INVALID: ${detail}`);
const digest = /^sha256:[0-9a-f]{64}$/u;

function same(left: LifecycleExternalEffect, right: LifecycleExternalEffect): boolean {
  return left.kind === right.kind && left.objectRef === right.objectRef && left.definitionDigest === right.definitionDigest;
}

function validate(effect: LifecycleExternalEffect, expectedKind: LifecycleExternalEffect['kind']): void {
  if (effect.kind !== expectedKind || effect.objectRef.length < 1 || Buffer.byteLength(effect.objectRef) > 4096 || !digest.test(effect.definitionDigest))
    throw invalid(`invalid ${expectedKind} observation`);
}

export function lifecycleMutationSettlement(error: unknown): Promise<void> | null {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  const settlements = new Set<Promise<void>>();
  // Native failures contain bounded effect owners plus their CLI/cause wrappers.
  // An uninspectable graph cannot prove retirement and must keep the gate closed.
  const maxNodes = 256;
  let visited = 0;
  while (pending.length > 0 && visited < maxNodes) {
    visited += 1;
    const current = pending.pop();
    if ((typeof current !== 'object' && typeof current !== 'function') || current === null || seen.has(current)) continue;
    seen.add(current);
    if ('processSettlement' in current && current.processSettlement instanceof Promise) settlements.add(current.processSettlement);
    if ('cause' in current) pending.push(current.cause);
    const failures = current instanceof AggregateError ? current.errors : current instanceof LifecycleExternalEffectApplyFailed ? current.cleanupFailures : [];
    if (failures.length > maxNodes - visited - pending.length) {
      settlements.add(Promise.reject(invalid('native failure graph exceeds retirement inspection bound')));
      break;
    }
    pending.push(...failures);
  }
  if (pending.length > 0 && visited === maxNodes) settlements.add(Promise.reject(invalid('native failure graph exceeds retirement inspection bound')));
  if (settlements.size === 0) return null;
  if (settlements.size === 1) return [...settlements][0]!;
  return Promise.all(settlements).then(() => undefined);
}

/** Build-time registry; native adapters remain the only owners of their definitions. */
export class LifecycleExternalEffectRegistry {
  private readonly owners: readonly LifecycleExternalEffectNativeOwner[];
  private unsettledProcess: Promise<void> | null = null;

  constructor(owners: readonly LifecycleExternalEffectNativeOwner[]) {
    const byKind = new Map(owners.map((owner) => [owner.kind, owner]));
    if (byKind.size !== owners.length) throw invalid('duplicate native owner kind');
    this.owners = LIFECYCLE_EXTERNAL_EFFECT_KINDS.flatMap((kind) => {
      const owner = byKind.get(kind);
      return owner === undefined ? [] : [owner];
    });
  }

  private requireSettledProcess(): void {
    if (this.unsettledProcess !== null) throw invalid('native CLI mutation has not settled');
  }

  /** Resource retirement only: callers must retain their exclusion while this is pending. */
  get pendingMutationSettlement(): Promise<void> | null {
    return this.unsettledProcess;
  }

  private retainProcessSettlement(settlement: Promise<void>): void {
    const combined = this.unsettledProcess === null ? settlement : Promise.all([this.unsettledProcess, settlement]).then(() => undefined);
    this.unsettledProcess = combined;
    void combined.then(
      () => {
        if (this.unsettledProcess === combined) this.unsettledProcess = null;
      },
      // A rejected retirement promise is not evidence that the writer closed.
      () => undefined,
    );
  }

  private retainUnsettledFailure(error: unknown): boolean {
    const settlement = lifecycleMutationSettlement(error);
    if (settlement === null) return false;
    this.retainProcessSettlement(settlement);
    return true;
  }

  async plan(context: LifecycleExternalEffectContext): Promise<readonly LifecycleExternalEffect[]> {
    this.requireSettledProcess();
    const result: LifecycleExternalEffect[] = [];
    for (const owner of this.owners) {
      const effect = await owner.plan(context);
      validate(effect, owner.kind);
      result.push(Object.freeze({ ...effect }));
    }
    return Object.freeze(result);
  }

  async planSubset(kinds: readonly LifecycleExternalEffect['kind'][], context: LifecycleExternalEffectContext): Promise<readonly LifecycleExternalEffect[]> {
    this.requireSettledProcess();
    const requested = new Set(kinds);
    if (requested.size !== kinds.length) throw invalid('observed effect subset contains a duplicate kind');
    const owners = this.owners.filter(({ kind }) => requested.has(kind));
    if (owners.length !== requested.size) throw invalid('observed effect subset has no canonical native owner');
    const result: LifecycleExternalEffect[] = [];
    for (const owner of owners) {
      const effect = await owner.plan(context);
      validate(effect, owner.kind);
      result.push(Object.freeze({ ...effect }));
    }
    return Object.freeze(result);
  }

  private ownersFor(
    effects: readonly LifecycleExternalEffect[],
    requireCompleteDenominator: boolean,
  ): readonly { readonly owner: LifecycleExternalEffectNativeOwner; readonly effect: LifecycleExternalEffect }[] {
    if (requireCompleteDenominator && effects.length !== this.owners.length) throw invalid('planned effect denominator differs from the registry');
    if (requireCompleteDenominator && effects.some((effect, index) => effect.kind !== this.owners[index]?.kind)) {
      throw invalid('planned effect order differs from the registry');
    }
    const owners = new Map(this.owners.map((owner) => [owner.kind, owner]));
    const seen = new Set<LifecycleExternalEffect['kind']>();
    return effects.map((effect) => {
      if (seen.has(effect.kind)) throw invalid('planned effect subset contains a duplicate kind');
      seen.add(effect.kind);
      const owner = owners.get(effect.kind);
      if (owner === undefined) throw invalid(`missing native owner for ${effect.kind}`);
      validate(effect, owner.kind);
      return { owner, effect };
    });
  }

  resetRegistration(effect: LifecycleExternalEffect, context: LifecycleExternalEffectContext): NativeResetRegistration | null {
    this.requireSettledProcess();
    const { owner } = this.ownersFor([effect], false)[0]!;
    return owner.resetRegistration?.(effect, context) ?? null;
  }

  private async cleanupState(
    owner: LifecycleExternalEffectNativeOwner,
    effect: LifecycleExternalEffect,
    context: LifecycleExternalEffectContext,
  ): Promise<LifecycleExternalEffectCleanupState> {
    if (owner.queryCleanupState !== undefined) {
      const state = await owner.queryCleanupState(effect.objectRef, context);
      if (state !== 'EXACT') return state;
      const observed = await owner.query(effect.objectRef, context);
      if (observed === null || !same(observed, effect)) throw invalid(`${effect.kind} changed before mutation`);
      return 'EXACT';
    }
    const observed = await owner.query(effect.objectRef, context);
    if (observed === null) return 'ABSENT';
    if (!same(observed, effect)) throw invalid(`${effect.kind} changed before mutation`);
    return 'EXACT';
  }

  private async prepare(
    planned: readonly LifecycleExternalEffect[],
    context: LifecycleExternalEffectContext,
    requireCompleteDenominator: boolean,
  ): Promise<readonly LifecycleExternalEffectApplyEntry[]> {
    const result: LifecycleExternalEffectApplyEntry[] = [];
    for (const { owner, effect } of this.ownersFor(planned, requireCompleteDenominator)) {
      const state = await this.cleanupState(owner, effect, context);
      if (process.platform === 'win32' && state === 'PARTIAL_CONFLICT') {
        if (owner.captureState === undefined || owner.restoreState === undefined) throw invalid(`${effect.kind} requires a persisted replacement prestate`);
        const beforeState = await owner.captureState(effect, context);
        if (beforeState.length === 0 || Buffer.byteLength(beforeState) > 256 * 1024) throw invalid(`${effect.kind} native prestate is invalid`);
        result.push(Object.freeze({ effect: Object.freeze({ ...effect }), disposition: 'REPLACE', beforeState }));
        continue;
      }
      result.push(Object.freeze({ effect: Object.freeze({ ...effect }), disposition: state === 'EXACT' ? 'PRESERVE' : 'REGISTER' }));
    }
    return Object.freeze(result);
  }

  /** Classifies the complete denominator without mutating any native profile. */
  prepareApply(planned: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<readonly LifecycleExternalEffectApplyEntry[]> {
    this.requireSettledProcess();
    return this.prepare(planned, context, true);
  }

  prepareApplySubset(
    planned: readonly LifecycleExternalEffect[],
    context: LifecycleExternalEffectContext,
  ): Promise<readonly LifecycleExternalEffectApplyEntry[]> {
    this.requireSettledProcess();
    return this.prepare(planned, context, false);
  }

  private async removeOne(
    owner: LifecycleExternalEffectNativeOwner,
    effect: LifecycleExternalEffect,
    context: LifecycleExternalEffectContext,
    onRemovalSettled?: () => void,
  ): Promise<void> {
    const state = await this.cleanupState(owner, effect, context);
    if (state !== 'ABSENT') {
      if (onRemovalSettled === undefined) await owner.remove(effect, context);
      else await owner.remove(effect, context, onRemovalSettled);
    }
    const afterState =
      owner.queryCleanupState === undefined
        ? (await owner.query(effect.objectRef, context)) === null
          ? 'ABSENT'
          : 'EXACT'
        : await owner.queryCleanupState(effect.objectRef, context);
    if (afterState !== 'ABSENT') throw invalid(`${effect.kind} remained after cleanup`);
  }

  private async removeAll(
    expected: readonly LifecycleExternalEffect[],
    context: LifecycleExternalEffectContext,
    onRemovalSettled?: () => void,
  ): Promise<readonly unknown[]> {
    const failures: unknown[] = [];
    const steps = this.ownersFor(expected, false);
    for (const { owner, effect } of [...steps].reverse()) {
      try {
        await this.removeOne(owner, effect, context, onRemovalSettled);
      } catch (error) {
        failures.push(error);
        if (this.retainUnsettledFailure(error)) break;
      }
    }
    return Object.freeze(failures);
  }

  private async applyPrepared(
    prepared: readonly LifecycleExternalEffectApplyEntry[],
    context: LifecycleExternalEffectContext,
    requireCompleteDenominator: boolean,
    mode: 'INITIAL' | 'RESUME' = 'INITIAL',
  ): Promise<readonly LifecycleExternalEffect[]> {
    const steps = this.ownersFor(
      prepared.map(({ effect }) => effect),
      requireCompleteDenominator,
    );
    if (steps.length !== prepared.length) throw invalid('prepared effect denominator differs');
    for (let index = 0; index < steps.length; index += 1) {
      const entry = prepared[index]!;
      if (entry.disposition !== 'REGISTER' && entry.disposition !== 'PRESERVE' && entry.disposition !== 'REPLACE')
        throw invalid('prepared effect disposition is invalid');
      if (entry.disposition === 'REPLACE') {
        const { owner } = steps[index]!;
        if (
          process.platform !== 'win32' ||
          owner.captureState === undefined ||
          owner.restoreState === undefined ||
          (mode === 'INITIAL' && (await owner.captureState(entry.effect, context)) !== entry.beforeState)
        )
          throw invalid(`${entry.effect.kind} changed after replacement preflight`);
        if (mode === 'RESUME') await this.cleanupState(owner, entry.effect, context);
        continue;
      }
      const state = await this.cleanupState(steps[index]!.owner, entry.effect, context);
      if (entry.disposition === 'PRESERVE' && state !== 'EXACT') throw invalid(`${entry.effect.kind} changed after apply preflight`);
      if (process.platform === 'win32' && mode === 'INITIAL' && entry.disposition === 'REGISTER' && state !== 'ABSENT')
        throw invalid(`${entry.effect.kind} appeared after apply preflight`);
    }

    const created: LifecycleExternalEffect[] = [];
    for (let index = 0; index < steps.length; index += 1) {
      const { owner, effect } = steps[index]!;
      if (prepared[index]!.disposition === 'PRESERVE') continue;
      const entry = prepared[index]!;
      let applyCompleted = false;
      try {
        if (mode === 'RESUME' && (await this.cleanupState(owner, effect, context)) === 'EXACT') {
          if (entry.disposition === 'REGISTER') created.push(effect);
          continue;
        }
        await owner.apply(effect, context);
        applyCompleted = true;
        if (entry.disposition === 'REGISTER') created.push(effect);
        const observed = await owner.query(effect.objectRef, context);
        if (observed === null || !same(observed, effect)) throw invalid(`${owner.kind} did not attest after apply`);
      } catch (error) {
        if (this.retainUnsettledFailure(error)) {
          throw new LifecycleExternalEffectApplyFailed(error, Object.freeze([...created]), Object.freeze([]));
        }
        const observationFailures: unknown[] = [];
        if (!applyCompleted && entry.disposition === 'REGISTER') {
          try {
            if ((await this.cleanupState(owner, effect, context)) !== 'ABSENT') created.push(effect);
          } catch (observationError) {
            if (this.retainUnsettledFailure(observationError)) {
              throw new LifecycleExternalEffectApplyFailed(error, Object.freeze([...created]), Object.freeze([observationError]));
            }
            if (process.platform === 'win32') observationFailures.push(observationError);
            else created.push(effect);
          }
        }
        const affected = prepared.slice(0, index + 1).filter((candidate) => candidate.disposition === 'REPLACE' || created.includes(candidate.effect));
        const cleanupFailures = [
          ...observationFailures,
          ...(await (process.platform === 'win32' ? this.rollbackEntries(affected, context) : this.removeAll(created, context))),
        ];
        throw new LifecycleExternalEffectApplyFailed(error, Object.freeze([...created]), cleanupFailures);
      }
    }
    return Object.freeze(prepared.map(({ effect }) => effect));
  }

  async apply(planned: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<readonly LifecycleExternalEffect[]> {
    this.requireSettledProcess();
    return this.applyPrepared(await this.prepareApply(planned, context), context, true);
  }

  async applySubset(planned: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<readonly LifecycleExternalEffect[]> {
    this.requireSettledProcess();
    return this.applyPrepared(await this.prepareApplySubset(planned, context), context, false);
  }

  applyPreparedPlan(
    prepared: readonly LifecycleExternalEffectApplyEntry[],
    context: LifecycleExternalEffectContext,
    mode: 'INITIAL' | 'RESUME' = 'INITIAL',
  ): Promise<readonly LifecycleExternalEffect[]> {
    this.requireSettledProcess();
    return this.applyPrepared(prepared, context, true, mode);
  }

  async prepareRefresh(
    previous: readonly LifecycleExternalEffect[],
    context: LifecycleExternalEffectContext,
  ): Promise<{
    effects: readonly LifecycleExternalEffect[];
    replacements: readonly LifecycleExternalEffectRefresh[];
  }> {
    this.requireSettledProcess();
    const effects = await this.plan(context);
    const steps = this.ownersFor(previous, true);
    const replacements: LifecycleExternalEffectRefresh[] = [];
    for (const [index, { owner, effect }] of steps.entries()) {
      const after = effects[index]!;
      if (effect.kind !== after.kind || effect.objectRef !== after.objectRef) throw invalid('refresh cannot change native effect identity');
      if (same(effect, after)) continue;
      if (owner.captureRefresh === undefined || owner.applyRefresh === undefined) throw invalid(`${effect.kind} has no definition refresh owner`);
      const beforeState = await owner.captureRefresh(effect, context);
      if (beforeState.length === 0 || Buffer.byteLength(beforeState) > 4 * 1024 * 1024) throw invalid('definition refresh state exceeds its bound');
      replacements.push({ before: effect, after, beforeState });
    }
    return { effects, replacements };
  }

  async applyRefresh(replacements: readonly LifecycleExternalEffectRefresh[], context: LifecycleExternalEffectContext): Promise<void> {
    this.requireSettledProcess();
    const steps = this.ownersFor(
      replacements.map(({ after }) => after),
      false,
    );
    for (const [index, { owner, effect }] of steps.entries()) {
      const replacement = replacements[index]!;
      if (replacement.before.kind !== effect.kind || replacement.before.objectRef !== effect.objectRef || owner.applyRefresh === undefined)
        throw invalid('definition refresh identity differs');
      try {
        await owner.applyRefresh(replacement, context);
        const observed = await owner.query(effect.objectRef, context);
        if (observed === null || !same(observed, effect)) throw invalid(`${effect.kind} did not attest after refresh`);
      } catch (error) {
        this.retainUnsettledFailure(error);
        throw error;
      }
    }
  }

  async query(expected: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<boolean> {
    this.requireSettledProcess();
    if (expected.length !== this.owners.length) throw invalid('expected effect denominator differs from the registry');
    let complete = true;
    for (let index = 0; index < this.owners.length; index += 1) {
      const owner = this.owners[index]!;
      const effect = expected[index]!;
      validate(effect, owner.kind);
      const observed = await owner.query(effect.objectRef, context);
      if (observed === null || !same(observed, effect)) complete = false;
    }
    return complete;
  }

  async querySubset(expected: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<boolean> {
    this.requireSettledProcess();
    const owners = new Map(this.owners.map((owner) => [owner.kind, owner]));
    const seen = new Set<LifecycleExternalEffect['kind']>();
    let complete = true;
    for (const effect of expected) {
      if (seen.has(effect.kind)) throw invalid('expected effect subset contains a duplicate kind');
      seen.add(effect.kind);
      const owner = owners.get(effect.kind);
      if (owner === undefined) throw invalid(`missing native owner for ${effect.kind}`);
      validate(effect, owner.kind);
      const observed = await owner.query(effect.objectRef, context);
      if (observed === null || !same(observed, effect)) complete = false;
    }
    return complete;
  }

  async queryAbsent(expected: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<boolean> {
    this.requireSettledProcess();
    let absent = true;
    for (const { owner, effect } of this.ownersFor(expected, false)) {
      if ((await this.cleanupState(owner, effect, context)) !== 'ABSENT') absent = false;
    }
    return absent;
  }

  async remove(expected: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext, onRemovalSettled?: () => void): Promise<void> {
    this.requireSettledProcess();
    if (onRemovalSettled !== undefined && expected.length !== 1) throw invalid('settlement requires a single planned effect');
    const failures = await this.removeAll(expected, context, onRemovalSettled);
    if (failures.length > 0) throw new AggregateError(failures, 'LIFECYCLE_EXTERNAL_EFFECT_CLEANUP_FAILED');
  }

  prepareRemovalWithNativeIntent(effect: LifecycleExternalEffect, context: LifecycleExternalEffectContext): ((intent: NativeUnlinkIntent) => void) | null {
    this.requireSettledProcess();
    const { owner } = this.ownersFor([effect], false)[0]!;
    return owner.prepareRemovalWithNativeIntent?.(effect, context) ?? null;
  }

  private async rollbackEntries(prepared: readonly LifecycleExternalEffectApplyEntry[], context: LifecycleExternalEffectContext): Promise<readonly unknown[]> {
    const steps = this.ownersFor(
      prepared.map(({ effect }) => effect),
      false,
    );
    const failures: unknown[] = [];
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const entry = prepared[index]!;
      const { owner, effect } = steps[index]!;
      try {
        if (entry.disposition === 'REGISTER') await this.removeOne(owner, effect, context);
        else if (entry.disposition === 'REPLACE') {
          if (process.platform !== 'win32' || owner.restoreState === undefined || owner.captureState === undefined)
            throw invalid(`${effect.kind} has no native prestate owner`);
          await owner.restoreState(effect, entry.beforeState, context);
          if ((await owner.captureState(effect, context)) !== entry.beforeState) throw invalid(`${effect.kind} prestate was not restored`);
        } else if (entry.disposition !== 'PRESERVE') throw invalid('prepared effect disposition is invalid');
      } catch (error) {
        failures.push(error);
        if (this.retainUnsettledFailure(error)) break;
      }
    }
    return Object.freeze(failures);
  }

  async rollbackPreparedPlan(prepared: readonly LifecycleExternalEffectApplyEntry[], context: LifecycleExternalEffectContext): Promise<void> {
    this.requireSettledProcess();
    if (process.platform !== 'win32')
      return this.remove(
        prepared.filter(({ disposition }) => disposition === 'REGISTER').map(({ effect }) => effect),
        context,
      );
    const failures = await this.rollbackEntries(prepared, context);
    if (failures.length > 0) throw new AggregateError(failures, 'LIFECYCLE_EXTERNAL_EFFECT_ROLLBACK_FAILED');
  }

  async removeRetired(expected: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<void> {
    this.requireSettledProcess();
    const owners = new Map(this.owners.map((owner) => [owner.kind, owner]));
    for (const effect of [...expected].reverse()) {
      const owner = owners.get(effect.kind);
      if (owner === undefined) throw invalid(`missing native owner for ${effect.kind}`);
      validate(effect, owner.kind);
      if (owner.removeRetired === undefined) throw invalid(`missing retired cleanup owner for ${effect.kind}`);
      try {
        await owner.removeRetired(effect, context);
        if ((await owner.query(effect.objectRef, context)) !== null) throw invalid(`${effect.kind} remained after retired cleanup`);
      } catch (error) {
        this.retainUnsettledFailure(error);
        throw error;
      }
    }
  }
}
