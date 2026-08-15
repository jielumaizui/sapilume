import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
import type { ModelRole } from '@sapilume/core/user-control-contract';

export interface ModelProfileDraft {
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly inputBudgetTokens: string;
  readonly outputBudgetTokens: string;
  readonly dimension: string;
  readonly candidateLimit: string;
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
  dimension: '1536',
  candidateLimit: '50',
  timeoutMs: '30000',
  credentialAction: 'keep',
  secret: '',
};

/** Atomically derives every editable, non-secret fact from one server profile. */
export function modelProfileEditor(
  profile: ModelProfileView | null,
  role: ModelRole = 'LLM',
): ModelProfileEditor {
  return {
    profile,
    dirty: false,
    draft:
      profile === null
        ? { ...EMPTY_DRAFT, dimension: role === 'EMBEDDING' ? '1536' : EMPTY_DRAFT.dimension }
        : {
            endpointUrl: profile.endpointUrl,
            modelId: profile.modelId,
            inputBudgetTokens: profile.limits.kind === 'LLM'
              ? String(profile.limits.inputBudgetTokens)
              : EMPTY_DRAFT.inputBudgetTokens,
            outputBudgetTokens: profile.limits.kind === 'LLM'
              ? String(profile.limits.outputBudgetTokens)
              : EMPTY_DRAFT.outputBudgetTokens,
            dimension: profile.limits.kind === 'EMBEDDING'
              ? String(profile.limits.dimension)
              : EMPTY_DRAFT.dimension,
            candidateLimit: profile.limits.kind === 'RERANKER'
              ? String(profile.limits.candidateLimit)
              : EMPTY_DRAFT.candidateLimit,
            timeoutMs: String(profile.limits.timeoutMs),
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
  role: ModelRole = 'LLM',
): ModelProfileEditor {
  return editor.dirty ? editor : modelProfileEditor(profile, role);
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
