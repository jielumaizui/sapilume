import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
import type { ModelRole, ModelAdapterKind, LlmStructuredOutputMode } from '@sapilume/core/user-control-contract';

export interface ModelProfileDraft {
  readonly adapterKind: ModelAdapterKind;
  readonly structuredOutput: LlmStructuredOutputMode;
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
  readonly role: ModelRole;
  readonly profile: ModelProfileView | null;
  readonly draft: ModelProfileDraft;
  readonly dirty: boolean;
}

const EMPTY_DRAFT: ModelProfileDraft = {
  adapterKind: 'OPENAI_COMPATIBLE',
  structuredOutput: 'json_schema',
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
export function modelProfileEditor(profile: ModelProfileView | null, role: ModelRole = 'LLM'): ModelProfileEditor {
  return {
    role,
    profile,
    dirty: false,
    draft:
      profile === null
        ? { ...EMPTY_DRAFT }
        : {
            endpointUrl: profile.endpointUrl,
            adapterKind: profile.adapterKind,
            structuredOutput: profile.limits.kind === 'LLM' ? (profile.limits.structuredOutput ?? 'json_schema') : 'json_schema',
            modelId: profile.modelId,
            inputBudgetTokens: profile.limits.kind === 'LLM' ? String(profile.limits.inputBudgetTokens) : EMPTY_DRAFT.inputBudgetTokens,
            outputBudgetTokens: profile.limits.kind === 'LLM' ? String(profile.limits.outputBudgetTokens) : EMPTY_DRAFT.outputBudgetTokens,
            dimension: profile.limits.kind === 'EMBEDDING' ? String(profile.limits.dimension) : EMPTY_DRAFT.dimension,
            candidateLimit: profile.limits.kind === 'RERANKER' ? String(profile.limits.candidateLimit) : EMPTY_DRAFT.candidateLimit,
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
export function refreshModelProfileEditor(editor: ModelProfileEditor, profile: ModelProfileView | null, role: ModelRole = 'LLM'): ModelProfileEditor {
  return editor.role === role && editor.dirty ? editor : modelProfileEditor(profile, role);
}

function sameProfileVersion(left: ModelProfileView | null, right: ModelProfileView | null): boolean {
  return left === null
    ? right === null
    : right !== null && left.role === right.role && left.profileId === right.profileId && left.generation === right.generation;
}

/**
 * Adopts one command result only while the editor still belongs to the exact
 * submitted profile version. Edits made after submission keep their draft,
 * while the returned profile advances the next command's CAS generation.
 */
export function adoptModelProfileResult(
  editor: ModelProfileEditor,
  submitted: ModelProfileEditor,
  profile: ModelProfileView,
  role: ModelRole,
): ModelProfileEditor {
  if (
    editor.role !== role ||
    submitted.role !== role ||
    profile.role !== role ||
    !sameProfileVersion(editor.profile, submitted.profile) ||
    (submitted.profile !== null && (profile.profileId !== submitted.profile.profileId || profile.generation < submitted.profile.generation))
  ) {
    return editor;
  }
  if (editor === submitted || !editor.dirty) return modelProfileEditor(profile, role);
  return { ...editor, profile };
}

export function editModelProfileDraft<K extends keyof ModelProfileDraft>(editor: ModelProfileEditor, key: K, value: ModelProfileDraft[K]): ModelProfileEditor {
  return {
    ...editor,
    dirty: true,
    draft: { ...editor.draft, [key]: value },
  };
}
