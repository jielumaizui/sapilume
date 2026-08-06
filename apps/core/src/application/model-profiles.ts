import { createHash, randomUUID } from 'node:crypto';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type {
  CognitionModelProfile,
  UserControl,
} from '../modules/user-control/user-control.js';

/** The LLM profile as the browser Settings model card renders it. */
export interface LlmModelProfileView {
  readonly profileId: string;
  readonly adapterKind: 'OPENAI_COMPATIBLE';
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly processingLocation: 'LOCAL' | 'REMOTE';
  readonly credentialSet: boolean;
  readonly credentialFingerprint: string | null;
  readonly inputBudgetTokens: number;
  readonly outputBudgetTokens: number;
  readonly timeoutMs: number;
  readonly state: 'candidate';
  readonly generation: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type LlmProfileCredentialCommand =
  | { readonly action: 'keep' }
  | { readonly action: 'set'; readonly secret: string }
  | { readonly action: 'clear' };

export class ModelCredentialUnknown extends Error {
  readonly code = 'MODEL_CREDENTIAL_UNKNOWN';

  constructor() {
    super('credential action "keep" requires an existing profile');
    this.name = 'ModelCredentialUnknown';
  }
}

function fingerprintOf(secret: string): string {
  return `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}`;
}

function toView(profile: CognitionModelProfile): LlmModelProfileView {
  if (profile.state !== 'candidate') {
    throw new Error('F1-02 exposes candidate profiles only');
  }
  return {
    profileId: profile.profileId,
    adapterKind: profile.adapterKind,
    endpointUrl: profile.endpointUrl,
    modelId: profile.modelId,
    processingLocation: profile.processingLocation,
    credentialSet: profile.credentialRef !== null,
    credentialFingerprint: profile.credentialFingerprint,
    inputBudgetTokens: profile.inputBudgetTokens,
    outputBudgetTokens: profile.outputBudgetTokens,
    timeoutMs: profile.timeoutMs,
    state: 'candidate',
    generation: profile.generation,
    createdAtMs: profile.createdAtMs,
    updatedAtMs: profile.updatedAtMs,
  };
}

/**
 * LLM candidate profile coordination (F1-02). The secret only ever enters
 * the SecureCredentialStore; SQLite keeps the account reference and the
 * irreversible fingerprint. There is deliberately no smoke/activate here
 * (F1-04), and the secret never appears in any return value.
 */
export class ModelProfileService {
  constructor(
    private readonly dependencies: {
      userControl: UserControl;
      credentials: SecureCredentialStore;
      credentialService: string;
      credentialAccountFor: (profileId: string) => string;
    },
  ) {}

  /** The candidate the Settings model card edits, or null when none exists. */
  currentLlmProfile(): LlmModelProfileView | null {
    const candidate = this.dependencies.userControl
      .listCognitionModelProfiles()
      .filter((profile) => profile.state === 'candidate')
      .sort((left, right) => right.updatedAtMs - left.updatedAtMs)[0];
    return candidate === undefined ? null : toView(candidate);
  }

  /**
   * Creates or edits the LLM candidate. A new credential is stored before
   * the profile row commits; on a profile failure the fresh secret is
   * removed again. The secret is never returned, logged or fingerprinted
   * beyond the irreversible digest.
   */
  async saveLlmProfile(input: {
    profileId?: string | undefined;
    endpointUrl: string;
    modelId: string;
    credential: LlmProfileCredentialCommand;
    inputBudgetTokens: number;
    outputBudgetTokens: number;
    timeoutMs: number;
  }): Promise<LlmModelProfileView> {
    const { credentials, credentialService, credentialAccountFor } = this.dependencies;
    const profileId = input.profileId ?? randomUUID();
    const existing =
      input.profileId === undefined
        ? null
        : (this.dependencies.userControl
            .listCognitionModelProfiles()
            .find((profile) => profile.profileId === input.profileId) ?? null);

    let credentialRef: string | null = null;
    let credentialFingerprint: string | null = null;
    let storedNewSecret = false;
    if (input.credential.action === 'keep') {
      if (existing === null) {
        throw new ModelCredentialUnknown();
      }
      credentialRef = existing.credentialRef;
      credentialFingerprint = existing.credentialFingerprint;
    } else if (input.credential.action === 'set') {
      credentialRef = credentialAccountFor(profileId);
      await credentials.delete(credentialService, credentialRef);
      await credentials.create(credentialService, credentialRef, input.credential.secret);
      storedNewSecret = true;
      credentialFingerprint = fingerprintOf(input.credential.secret);
    }
    // 'clear' leaves both references null; the old item is removed below.

    try {
      const saved = this.dependencies.userControl.saveCognitionModelProfileCandidate({
        profileId: input.profileId,
        createId: input.profileId === undefined ? profileId : undefined,
        endpointUrl: input.endpointUrl,
        modelId: input.modelId,
        credentialRef,
        credentialFingerprint,
        inputBudgetTokens: input.inputBudgetTokens,
        outputBudgetTokens: input.outputBudgetTokens,
        timeoutMs: input.timeoutMs,
      });
      if (input.credential.action === 'clear' && existing?.credentialRef) {
        await credentials.delete(credentialService, existing.credentialRef);
      }
      return toView(saved);
    } catch (error) {
      if (storedNewSecret && credentialRef !== null) {
        await credentials.delete(credentialService, credentialRef);
      }
      throw error;
    }
  }
}
