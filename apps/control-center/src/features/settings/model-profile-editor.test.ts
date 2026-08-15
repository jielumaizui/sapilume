import { describe, expect, it } from 'vitest';
import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
import {
  editModelProfileDraft,
  modelProfileEditor,
  refreshModelProfileEditor,
} from './model-profile-editor';

function profile(
  state: ModelProfileView['state'],
  generation: number = 4,
): ModelProfileView {
  return {
    profileId: 'llm-primary',
    role: 'LLM',
    adapterKind: 'OPENAI_COMPATIBLE',
    endpointUrl: 'https://models.example.com/v1/chat/completions',
    modelId: 'qwen3-production',
    destination: {
      scheme: 'https',
      host: 'models.example.com',
      port: 443,
      basePath: '/v1/chat/completions',
      tls: 'required',
      proxy: 'none',
      redirect: 'deny',
      transport: 'https-fetch/1',
    },
    destinationFingerprint: `sha256:${'d'.repeat(64)}`,
    credentialSet: true,
    credentialFingerprint: 'sha256:fixture',
    limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_536, timeoutMs: 45_000 },
    capabilityFingerprint: state === 'candidate' ? null : 'sha256:capability',
    state,
    generation,
    verifiedAtMs: state === 'candidate' ? null : 1_725_000_000_000,
    remoteProcessingGrants: state === 'active' ? [] : null,
    createdAtMs: 1_724_000_000_000,
    updatedAtMs: 1_725_000_000_000,
  };
}

describe('model profile editor', () => {
  it.each(['candidate', 'verified', 'active'] as const)(
    'hydrates every editable field from a %s profile without exposing the secret',
    (state) => {
      const editor = modelProfileEditor(profile(state));

      expect(editor.profile?.state).toBe(state);
      expect(editor.draft).toEqual({
        endpointUrl: 'https://models.example.com/v1/chat/completions',
        modelId: 'qwen3-production',
        inputBudgetTokens: '8192',
        outputBudgetTokens: '1536',
        dimension: '1536',
        candidateLimit: '50',
        timeoutMs: '45000',
        credentialAction: 'keep',
        secret: '',
      });
      expect(editor.dirty).toBe(false);
    },
  );

  it('uses explicit defaults only when no profile exists', () => {
    expect(modelProfileEditor(null)).toEqual({
      profile: null,
      dirty: false,
      draft: {
        endpointUrl: '',
        modelId: '',
        inputBudgetTokens: '4096',
        outputBudgetTokens: '1024',
        dimension: '1536',
        candidateLimit: '50',
        timeoutMs: '30000',
        credentialAction: 'keep',
        secret: '',
      },
    });
  });

  it('hydrates the Reranker candidate limit from its role-specific profile', () => {
    const reranker = modelProfileEditor({
      ...profile('active'),
      profileId: 'reranker-primary',
      role: 'RERANKER',
      limits: { kind: 'RERANKER', candidateLimit: 32, timeoutMs: 12_000 },
    }, 'RERANKER');

    expect(reranker.draft.candidateLimit).toBe('32');
    expect(reranker.draft.timeoutMs).toBe('12000');
  });

  it('hydrates a clean prop refresh atomically', () => {
    const refreshed = refreshModelProfileEditor(modelProfileEditor(profile('candidate')), {
      ...profile('verified', 5),
      modelId: 'qwen3-refreshed',
      limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_536, timeoutMs: 60_000 },
    });

    expect(refreshed.profile?.generation).toBe(5);
    expect(refreshed.draft.modelId).toBe('qwen3-refreshed');
    expect(refreshed.draft.timeoutMs).toBe('60000');
    expect(refreshed.dirty).toBe(false);
  });

  it('keeps a dirty draft and its CAS generation across a conflicting prop refresh', () => {
    const dirty = editModelProfileDraft(
      modelProfileEditor(profile('candidate', 4)),
      'timeoutMs',
      '55000',
    );
    const refreshed = refreshModelProfileEditor(dirty, profile('verified', 5));

    expect(refreshed).toBe(dirty);
    expect(refreshed.profile?.generation).toBe(4);
    expect(refreshed.draft.timeoutMs).toBe('55000');
  });
});
