import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';

export interface ModelProfileDraft {
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly inputBudgetTokens: string;
  readonly outputBudgetTokens: string;
  readonly timeoutMs: string;
  readonly credentialAction: 'keep' | 'set' | 'clear';
  readonly secret: string;
}

export interface ModelProfileEditor {
  readonly profile: ModelProfileView | null;
  readonly draft: ModelProfileDraft;
  readonly dirty: boolean;
}

const EMPTY_DRAFT: ModelProfileDraft = {
  endpointUrl: '',
  modelId: '',
  inputBudgetTokens: '4096',
  outputBudgetTokens: '1024',
  timeoutMs: '30000',
  credentialAction: 'keep',
  secret: '',
};

/** Atomically derives every editable, non-secret fact from one server profile. */
export function modelProfileEditor(profile: ModelProfileView | null): ModelProfileEditor {
  return {
    profile,
    dirty: false,
    draft:
      profile === null
        ? EMPTY_DRAFT
        : {
            endpointUrl: profile.endpointUrl,
            modelId: profile.modelId,
            inputBudgetTokens: String(profile.inputBudgetTokens),
            outputBudgetTokens: String(profile.outputBudgetTokens),
            timeoutMs: String(profile.timeoutMs),
            credentialAction: 'keep',
            secret: '',
          },
  };
}

/**
 * Server refreshes hydrate a clean editor. A dirty editor keeps the profile
 * generation it was based on, so save either succeeds against that exact
 * generation or reports the existing CAS conflict instead of silently
 * overwriting a newer server profile.
 */
export function refreshModelProfileEditor(
  editor: ModelProfileEditor,
  profile: ModelProfileView | null,
): ModelProfileEditor {
  return editor.dirty ? editor : modelProfileEditor(profile);
}

export function editModelProfileDraft<K extends keyof ModelProfileDraft>(
  editor: ModelProfileEditor,
  key: K,
  value: ModelProfileDraft[K],
): ModelProfileEditor {
  return {
    ...editor,
    dirty: true,
    draft: { ...editor.draft, [key]: value },
  };
}
