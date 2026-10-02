import { z } from 'zod';
import { type ConfigurationStore, ConfigurationValueInvalid } from '../../application/configuration-store.js';

export const CAPABILITY_USE_CHOICES_KEY = 'uc.capability.use_choices';
const ChoiceSchema = z
  .object({
    capabilityId: z.string().uuid(),
    candidateId: z.string().uuid(),
    evaluationId: z.string().uuid(),
    authorizationId: z.string().uuid(),
    purpose: z.literal('TASK'),
  })
  .strict();
const ChoicesSchema = z
  .array(ChoiceSchema)
  .max(12)
  .superRefine((choices, context) => {
    if (new Set(choices.map((choice) => choice.capabilityId)).size !== choices.length)
      context.addIssue({ code: 'custom', message: 'one use choice per capability required' });
  });
export type CapabilityUseChoice = z.infer<typeof ChoiceSchema>;

/** UC stores explicit use preferences; qualification and active pointers remain in EV. */
export class CapabilityUseChoices {
  constructor(private readonly store: ConfigurationStore) {}

  read(): { readonly revision: number; readonly choices: readonly CapabilityUseChoice[] } {
    const value = this.store.readValue(CAPABILITY_USE_CHOICES_KEY);
    if (value === null) return { revision: 0, choices: [] };
    let raw: unknown;
    try {
      raw = JSON.parse(value.valueJson ?? 'null');
    } catch {
      throw new ConfigurationValueInvalid(CAPABILITY_USE_CHOICES_KEY, 'persisted capability choices are invalid');
    }
    const parsed = ChoicesSchema.safeParse(raw);
    if (!parsed.success) throw new ConfigurationValueInvalid(CAPABILITY_USE_CHOICES_KEY, 'persisted capability choices are invalid');
    return { revision: value.revision, choices: parsed.data };
  }

  choose(choice: CapabilityUseChoice, expectedRevision: number): number {
    const parsed = ChoiceSchema.parse(choice),
      current = this.read();
    const choices = ChoicesSchema.parse(
      [...current.choices.filter((item) => item.capabilityId !== parsed.capabilityId), parsed].sort((left, right) =>
        left.capabilityId.localeCompare(right.capabilityId),
      ),
    );
    return this.store.saveValue({ key: CAPABILITY_USE_CHOICES_KEY, valueJson: JSON.stringify(choices), expectedRevision, applyMode: 'HOT' });
  }
}
