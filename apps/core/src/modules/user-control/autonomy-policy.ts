import { z } from 'zod';
import { ConfigurationValueInvalid, type ConfigurationStore } from '../../application/configuration-store.js';
import { AutonomyEnvelopeSchema, type AutonomyEnvelope } from './autonomy-envelope.js';

export const AUTONOMY_POLICY_KEY = 'uc.autonomy.policy';
export const AutonomyModeSchema = z.enum(['ARRANGE_ONLY', 'BOUNDED_AUTO', 'LEARNING_PAUSED']);
export type AutonomyMode = z.infer<typeof AutonomyModeSchema>;
const PolicySchema = z.object({ mode: AutonomyModeSchema, validatedUse: z.boolean(), envelope: AutonomyEnvelopeSchema.nullable().default(null) }).strict();

/** UC owns the choice; pausing learning preserves the user's prior validated-use choice. */
export class AutonomyPolicy {
  constructor(private readonly store: ConfigurationStore) {}

  readEffective() {
    const stored = this.store.readValue(AUTONOMY_POLICY_KEY);
    let value: unknown;
    try {
      value = stored === null ? { mode: 'ARRANGE_ONLY', validatedUse: false } : JSON.parse(stored.valueJson ?? 'null');
    } catch {
      throw new ConfigurationValueInvalid(AUTONOMY_POLICY_KEY, 'persisted autonomy policy is invalid');
    }
    const parsed = PolicySchema.safeParse(value);
    if (!parsed.success) throw new ConfigurationValueInvalid(AUTONOMY_POLICY_KEY, 'persisted autonomy policy is invalid');
    return {
      mode: parsed.data.mode,
      revision: stored?.revision ?? 0,
      canLearn: parsed.data.mode === 'BOUNDED_AUTO',
      canUseValidated: parsed.data.validatedUse,
      envelope: parsed.data.envelope,
    };
  }

  configure(input: { readonly mode: AutonomyMode; readonly expectedRevision: number; readonly envelope?: AutonomyEnvelope }): number {
    const mode = AutonomyModeSchema.parse(input.mode);
    const current = this.readEffective();
    return this.store.saveValue({
      key: AUTONOMY_POLICY_KEY,
      valueJson: JSON.stringify({
        mode,
        validatedUse:
          (input.envelope ?? current.envelope)?.useQualifiedCapabilities ?? (mode === 'LEARNING_PAUSED' ? current.canUseValidated : mode === 'BOUNDED_AUTO'),
        envelope: input.envelope === undefined ? current.envelope : AutonomyEnvelopeSchema.parse(input.envelope),
      }),
      expectedRevision: input.expectedRevision,
      applyMode: 'HOT',
    });
  }
}
