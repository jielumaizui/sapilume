import type { InstallationLifecyclePayload } from './installation-lifecycle-contract.js';

export type LifecycleExternalEffect = InstallationLifecyclePayload['coordinatorPayload']['externalEffects'][number];

export interface LifecycleExternalEffectContext {
  readonly installationId: string;
}

export const LIFECYCLE_EXTERNAL_EFFECT_KINDS = Object.freeze([
  'codex-marketplace',
  'codex-plugin',
  'claude-code-hooks',
  'claude-code-installation-identity',
  'opencode-plugin',
  'opencode-installation-identity',
  'hermes-plugin',
  'hermes-installation-identity',
  'cline-plugin',
  'cline-session-shutdown-hook',
  'cline-installation-identity',
  'openclaw-plugin-root',
  'openclaw-plugin-registration',
  'openclaw-installation-identity',
] as const);

export interface LifecycleExternalEffectNativeOwner {
  readonly kind: LifecycleExternalEffect['kind'];
  /** Computes exact expected bytes/ref without mutating the native profile. */
  plan(context: LifecycleExternalEffectContext): Promise<LifecycleExternalEffect>;
  apply(expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext): Promise<void>;
  query(objectRef: string, context: LifecycleExternalEffectContext): Promise<LifecycleExternalEffect | null>;
  remove(expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext): Promise<void>;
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

/** Build-time registry; native adapters remain the only owners of their definitions. */
export class LifecycleExternalEffectRegistry {
  private readonly owners: readonly LifecycleExternalEffectNativeOwner[];

  constructor(owners: readonly LifecycleExternalEffectNativeOwner[]) {
    const byKind = new Map(owners.map((owner) => [owner.kind, owner]));
    if (byKind.size !== owners.length) throw invalid('duplicate native owner kind');
    this.owners = LIFECYCLE_EXTERNAL_EFFECT_KINDS.flatMap((kind) => {
      const owner = byKind.get(kind);
      return owner === undefined ? [] : [owner];
    });
  }

  async plan(context: LifecycleExternalEffectContext): Promise<readonly LifecycleExternalEffect[]> {
    const result: LifecycleExternalEffect[] = [];
    for (const owner of this.owners) {
      const effect = await owner.plan(context);
      validate(effect, owner.kind);
      result.push(Object.freeze({ ...effect }));
    }
    return Object.freeze(result);
  }

  async planSubset(kinds: readonly LifecycleExternalEffect['kind'][], context: LifecycleExternalEffectContext): Promise<readonly LifecycleExternalEffect[]> {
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

  async apply(planned: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<readonly LifecycleExternalEffect[]> {
    if (planned.length !== this.owners.length) throw invalid('planned effect denominator differs from the registry');
    for (let index = 0; index < this.owners.length; index += 1) {
      const owner = this.owners[index]!;
      const expected = planned[index]!;
      validate(expected, owner.kind);
      await owner.apply(expected, context);
      const observed = await owner.query(expected.objectRef, context);
      if (observed === null || !same(observed, expected)) throw invalid(`${owner.kind} did not attest after apply`);
    }
    return planned;
  }

  async applySubset(planned: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<readonly LifecycleExternalEffect[]> {
    const owners = new Map(this.owners.map((owner) => [owner.kind, owner]));
    const seen = new Set<LifecycleExternalEffect['kind']>();
    for (const expected of planned) {
      if (seen.has(expected.kind)) throw invalid('planned effect subset contains a duplicate kind');
      seen.add(expected.kind);
      const owner = owners.get(expected.kind);
      if (owner === undefined) throw invalid(`missing native owner for ${expected.kind}`);
      validate(expected, owner.kind);
      await owner.apply(expected, context);
      const observed = await owner.query(expected.objectRef, context);
      if (observed === null || !same(observed, expected)) throw invalid(`${owner.kind} did not attest after apply`);
    }
    return planned;
  }

  async query(expected: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<boolean> {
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

  async remove(expected: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<void> {
    const owners = new Map(this.owners.map((owner) => [owner.kind, owner]));
    for (const effect of [...expected].reverse()) {
      const owner = owners.get(effect.kind);
      if (owner === undefined) throw invalid(`missing native owner for ${effect.kind}`);
      validate(effect, owner.kind);
      const before = await owner.query(effect.objectRef, context);
      if (before !== null && !same(before, effect)) throw invalid(`${effect.kind} changed before cleanup`);
      if (before !== null) await owner.remove(effect, context);
      if ((await owner.query(effect.objectRef, context)) !== null) throw invalid(`${effect.kind} remained after cleanup`);
    }
  }

  async removeRetired(expected: readonly LifecycleExternalEffect[], context: LifecycleExternalEffectContext): Promise<void> {
    const owners = new Map(this.owners.map((owner) => [owner.kind, owner]));
    for (const effect of [...expected].reverse()) {
      const owner = owners.get(effect.kind);
      if (owner === undefined) throw invalid(`missing native owner for ${effect.kind}`);
      validate(effect, owner.kind);
      if (owner.removeRetired === undefined) throw invalid(`missing retired cleanup owner for ${effect.kind}`);
      await owner.removeRetired(effect, context);
      if ((await owner.query(effect.objectRef, context)) !== null) throw invalid(`${effect.kind} remained after retired cleanup`);
    }
  }
}
