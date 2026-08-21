import type { ActivePair, InstallationLifecyclePayload } from './installation-lifecycle-contract.js';

export type LifecycleExternalEffect = InstallationLifecyclePayload['coordinatorPayload']['externalEffects'][number];

export interface LifecycleExternalEffectContext {
  readonly installationId: string;
  readonly pair: ActivePair;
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
}
