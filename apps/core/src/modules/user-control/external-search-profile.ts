import type { ConfigurationStore } from '../../application/configuration-store.js';
import { ConfigurationValueInvalid } from '../../application/configuration-store.js';
import { ExternalSearchProfileSchema, type ExternalSearchProfile } from './external-search-profile-contract.js';

export const EXTERNAL_SEARCH_PROFILE_KEY = 'p5.external_search_profile';

export class ExternalSearchProfileOwner {
  constructor(private readonly store: ConfigurationStore) {}

  read(): ExternalSearchProfile | null {
    const stored = this.store.readValue(EXTERNAL_SEARCH_PROFILE_KEY);
    if (stored === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(stored.valueJson ?? 'null');
    } catch {
      throw new ConfigurationValueInvalid(EXTERNAL_SEARCH_PROFILE_KEY, 'persisted profile is invalid');
    }
    const parsed = ExternalSearchProfileSchema.safeParse(value);
    if (!parsed.success || parsed.data.generation !== stored.revision || parsed.data.confirmedCreditAllowance !== null)
      throw new ConfigurationValueInvalid(EXTERNAL_SEARCH_PROFILE_KEY, 'persisted profile is invalid');
    return parsed.data;
  }

  save(profile: ExternalSearchProfile, expectedGeneration: number): ExternalSearchProfile {
    const parsed = ExternalSearchProfileSchema.parse(profile);
    if (parsed.confirmedCreditAllowance !== null)
      throw new ConfigurationValueInvalid(EXTERNAL_SEARCH_PROFILE_KEY, 'provider allowance belongs to SourceEvidence');
    if (parsed.generation !== expectedGeneration + 1) throw new ConfigurationValueInvalid(EXTERNAL_SEARCH_PROFILE_KEY, 'generation mismatch');
    this.store.saveValue({
      key: EXTERNAL_SEARCH_PROFILE_KEY,
      valueJson: JSON.stringify(parsed),
      expectedRevision: expectedGeneration,
      applyMode: 'HOT',
    });
    return parsed;
  }
}
