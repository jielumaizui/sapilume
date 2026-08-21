// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
import { dataLifecycleClient } from '../../api/data-lifecycle-client';
import { userControlClient } from '../../api/user-control-client';
import { ModelProfileCard } from './ModelProfileCard';

const ACTIVE_PROFILE: ModelProfileView = {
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
  credentialFingerprint: 'sha256:fixture-only',
  limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_536, timeoutMs: 45_000 },
  capabilityFingerprint: 'sha256:capability',
  state: 'active',
  generation: 4,
  verifiedAtMs: 1_725_000_000_000,
  remoteProcessingGrants: [],
  createdAtMs: 1_724_000_000_000,
  updatedAtMs: 1_725_000_000_000,
};

const CANDIDATE_PROFILE: ModelProfileView = {
  ...ACTIVE_PROFILE,
  state: 'candidate',
  generation: 2,
  verifiedAtMs: null,
};
const VERIFIED_PROFILE: ModelProfileView = {
  ...ACTIVE_PROFILE,
  state: 'verified',
  generation: 3,
};
const GRANTED_PROFILE: ModelProfileView = {
  ...ACTIVE_PROFILE,
  remoteProcessingGrants: ['COGNITION_INTERPRETATION', 'COGNITION_CONSOLIDATION', 'EVIDENCE_ANSWER'],
};
const EMBEDDING_PROFILE: ModelProfileView = {
  ...ACTIVE_PROFILE,
  profileId: 'embedding-primary',
  role: 'EMBEDDING',
  endpointUrl: 'https://models.example.com/v1/embeddings',
  modelId: 'embed-v1',
  destination: { ...ACTIVE_PROFILE.destination, basePath: '/v1/embeddings' },
  limits: { kind: 'EMBEDDING', dimension: 1536, timeoutMs: 30_000 },
  remoteProcessingGrants: ['EMBEDDING_INDEX', 'EMBEDDING_QUERY'],
};
const RERANKER_PROFILE: ModelProfileView = {
  ...ACTIVE_PROFILE,
  profileId: 'reranker-primary',
  role: 'RERANKER',
  endpointUrl: 'https://models.example.com/v1/rerank',
  modelId: 'rerank-v1',
  destination: { ...ACTIVE_PROFILE.destination, basePath: '/v1/rerank' },
  limits: { kind: 'RERANKER', candidateLimit: 50, timeoutMs: 1_000 },
  remoteProcessingGrants: [],
};

function control<T extends HTMLInputElement | HTMLSelectElement>(container: HTMLElement, label: string): T {
  const element = container.querySelector<T>(`[aria-label="${label}"]`);
  if (element === null) throw new Error(`missing control: ${label}`);
  return element;
}

async function change(element: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
  await act(async () => {
    const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? 'change' : 'input', {
        bubbles: true,
      }),
    );
  });
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label);
  if (match === undefined) throw new Error(`missing button: ${label}`);
  return match;
}

async function click(element: HTMLButtonElement): Promise<void> {
  await act(async () => {
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe('ModelProfileCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.spyOn(userControlClient, 'evidenceAnswerQualificationStatus').mockResolvedValue({
      state: 'UNQUALIFIED',
      qualifiedModes: 0,
      executableModes: 1,
      modelIdentityKind: null,
      expiresAtMs: null,
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders every persisted non-secret field from the initial profile', () => {
    const markup = renderToStaticMarkup(<ModelProfileCard locale="en" role="LLM" initialProfile={ACTIVE_PROFILE} />);

    expect(markup).toContain('value="https://models.example.com/v1/chat/completions"');
    expect(markup).toContain('value="qwen3-production"');
    expect(markup).toContain('value="8192"');
    expect(markup).toContain('value="1536"');
    expect(markup).toContain('value="45000"');
    expect(markup).toContain('models.example.com:443');
    expect(markup).not.toContain('fixture-secret');
  });

  it('saves the edited candidate including the write-only credential action', async () => {
    const save = vi.spyOn(userControlClient, 'saveModelProfile').mockResolvedValue(CANDIDATE_PROFILE);
    await act(async () => root.render(<ModelProfileCard locale="en" role="LLM" initialProfile={null} />));

    await change(control(container, 'Endpoint URL'), ACTIVE_PROFILE.endpointUrl);
    await change(control(container, 'Model ID'), ACTIVE_PROFILE.modelId);
    await change(control(container, 'Credential action'), 'set');
    await change(control(container, 'New credential (stored in Keychain only)'), 'fixture-secret');
    await change(control(container, 'Input budget (tokens)'), '8192');
    await change(control(container, 'Output budget (tokens)'), '1536');
    await change(control(container, 'Timeout per call (ms)'), '45000');
    await click(button(container, 'Save candidate'));

    expect(save).toHaveBeenCalledWith({
      role: 'LLM',
      endpointUrl: ACTIVE_PROFILE.endpointUrl,
      modelId: ACTIVE_PROFILE.modelId,
      credential: { action: 'set', secret: 'fixture-secret' },
      inputBudgetTokens: 8_192,
      outputBudgetTokens: 1_536,
      timeoutMs: 45_000,
    });
    expect(container.textContent).toContain('Candidate saved.');
    expect(container.innerHTML).not.toContain('fixture-secret');
  });

  it('runs candidate smoke, activation and exact remote grant as one stateful workflow', async () => {
    const smoke = vi.spyOn(userControlClient, 'smokeModelProfile').mockResolvedValue(VERIFIED_PROFILE);
    const activate = vi.spyOn(userControlClient, 'activateModelProfile').mockResolvedValue(ACTIVE_PROFILE);
    const grant = vi.spyOn(dataLifecycleClient, 'grantDataUse').mockResolvedValue([]);
    const reload = vi
      .spyOn(userControlClient, 'modelProfile')
      .mockResolvedValueOnce({
        ...ACTIVE_PROFILE,
        remoteProcessingGrants: ['COGNITION_INTERPRETATION'],
      })
      .mockResolvedValueOnce({
        ...ACTIVE_PROFILE,
        remoteProcessingGrants: ['COGNITION_INTERPRETATION', 'COGNITION_CONSOLIDATION'],
      })
      .mockResolvedValueOnce(GRANTED_PROFILE);
    await act(async () => root.render(<ModelProfileCard locale="en" role="LLM" initialProfile={CANDIDATE_PROFILE} />));

    await click(button(container, 'Test with synthetic input'));
    expect(smoke).toHaveBeenCalledWith('LLM', { profileId: 'llm-primary', expectedGeneration: 2 });
    expect(container.textContent).toContain('Synthetic smoke passed; ready to activate.');

    await click(button(container, 'Activate'));
    expect(activate).toHaveBeenCalledWith('LLM', { profileId: 'llm-primary', expectedGeneration: 3 });
    expect(container.textContent).toContain('Profile activated.');

    await click(button(container, 'Grant interpretation'));
    expect(grant).toHaveBeenCalledWith('MODEL_PROCESSING', {
      processingLocation: 'REMOTE',
      providerId: 'llm-primary',
      profileGeneration: 4,
      modelRole: 'LLM',
      modelPurpose: 'COGNITION_INTERPRETATION',
      destinationFingerprint: `sha256:${'d'.repeat(64)}`,
    });
    await click(button(container, 'Grant consolidation'));
    expect(grant).toHaveBeenNthCalledWith(
      2,
      'MODEL_PROCESSING',
      expect.objectContaining({
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_CONSOLIDATION',
      }),
    );
    await click(button(container, 'Grant evidence answers'));
    expect(grant).toHaveBeenNthCalledWith(
      3,
      'MODEL_PROCESSING',
      expect.objectContaining({
        modelRole: 'LLM',
        modelPurpose: 'EVIDENCE_ANSWER',
      }),
    );
    expect(reload).toHaveBeenCalledTimes(3);
    expect(container.querySelector('[data-testid="model-remote-granted"]')).not.toBeNull();
  });

  it('keeps synthetic qualification separate from real-content permission', async () => {
    const qualify = vi
      .spyOn(userControlClient, 'qualifyEvidenceAnswer')
      .mockResolvedValueOnce({
        state: 'QUALIFIED',
        qualifiedModes: 4,
        executableModes: 4,
        modelIdentityKind: 'IMMUTABLE_REVISION',
        expiresAtMs: null,
      })
      .mockResolvedValueOnce({
        state: 'QUALIFIED',
        qualifiedModes: 4,
        executableModes: 4,
        modelIdentityKind: 'MUTABLE_ALIAS',
        expiresAtMs: Date.UTC(2026, 7, 17),
      });
    await act(async () => root.render(<ModelProfileCard locale="en" role="LLM" initialProfile={GRANTED_PROFILE} />));
    await act(async () => Promise.resolve());

    expect(container.querySelector('[data-testid="evidence-answer-qualification"]')).not.toBeNull();
    await click(button(container, 'Qualify immutable revision'));
    expect(qualify).toHaveBeenCalledWith('IMMUTABLE_REVISION');
    expect(container.textContent).toContain('Qualified for 4/4 current retrieval combinations.');
    await click(button(container, 'Qualify mutable alias (24h)'));
    expect(qualify).toHaveBeenLastCalledWith('MUTABLE_ALIAS');
    expect(container.textContent).toContain('Valid until');
  });

  it('does not let an obsolete qualification read overwrite the current profile snapshot', async () => {
    const oldStatus = deferred<Awaited<ReturnType<typeof userControlClient.evidenceAnswerQualificationStatus>>>();
    const currentStatus = deferred<Awaited<ReturnType<typeof userControlClient.evidenceAnswerQualificationStatus>>>();
    vi.mocked(userControlClient.evidenceAnswerQualificationStatus).mockReturnValueOnce(oldStatus.promise).mockReturnValueOnce(currentStatus.promise);
    await act(async () => root.render(<ModelProfileCard locale="en" role="LLM" initialProfile={GRANTED_PROFILE} />));
    await act(async () =>
      root.render(<ModelProfileCard locale="en" role="LLM" initialProfile={{ ...GRANTED_PROFILE, generation: GRANTED_PROFILE.generation + 1 }} />),
    );
    await act(async () =>
      currentStatus.resolve({
        state: 'QUALIFIED',
        qualifiedModes: 3,
        executableModes: 3,
        modelIdentityKind: 'IMMUTABLE_REVISION',
        expiresAtMs: null,
      }),
    );
    expect(container.textContent).toContain('Qualified for 3/3');

    await act(async () =>
      oldStatus.resolve({
        state: 'EXPIRED',
        qualifiedModes: 3,
        executableModes: 3,
        modelIdentityKind: 'MUTABLE_ALIAS',
        expiresAtMs: 1,
      }),
    );
    expect(container.textContent).toContain('Qualified for 3/3');
    expect(container.textContent).not.toContain('qualification expired');
  });

  it('keeps a failed command visible and permits clearing an existing credential', async () => {
    const smoke = vi.spyOn(userControlClient, 'smokeModelProfile').mockRejectedValue(new Error('synthetic failure'));
    const save = vi.spyOn(userControlClient, 'saveModelProfile').mockResolvedValue(CANDIDATE_PROFILE);
    await act(async () => root.render(<ModelProfileCard locale="en" role="LLM" initialProfile={CANDIDATE_PROFILE} />));

    await click(button(container, 'Test with synthetic input'));
    expect(smoke).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The change was not saved.');

    await change(control(container, 'Credential action'), 'clear');
    await click(button(container, 'Save candidate'));
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: 'llm-primary',
        expectedGeneration: 2,
        credential: { action: 'clear' },
      }),
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('renders Embedding limits and starts only the explicit local vector rebuild', async () => {
    vi.spyOn(userControlClient, 'vectorIndexStatus').mockResolvedValue({
      readiness: 'CURRENT',
      active: null,
      building: null,
      failed: null,
    });
    const rebuild = vi.spyOn(userControlClient, 'rebuildVectorIndex').mockResolvedValue({
      readiness: 'BUILDING',
      active: null,
      building: null,
      failed: null,
    });
    await act(async () => root.render(<ModelProfileCard locale="en" role="EMBEDDING" initialProfile={EMBEDDING_PROFILE} />));
    expect(control<HTMLInputElement>(container, 'Vector dimension').value).toBe('1536');
    expect(container.querySelector('[aria-label="Input budget (tokens)"]')).toBeNull();
    await click(button(container, 'Rebuild vectors'));
    expect(rebuild).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="vector-index-status"]')?.textContent).toContain('BUILDING');
  });

  it('keeps Embedding Index and Query as two explicit exact grants', async () => {
    vi.spyOn(userControlClient, 'vectorIndexStatus').mockResolvedValue({
      readiness: 'UNAVAILABLE',
      active: null,
      building: null,
      failed: null,
    });
    const grant = vi.spyOn(dataLifecycleClient, 'grantDataUse').mockResolvedValue([]);
    vi.spyOn(userControlClient, 'modelProfile')
      .mockResolvedValueOnce({ ...EMBEDDING_PROFILE, remoteProcessingGrants: ['EMBEDDING_INDEX'] })
      .mockResolvedValueOnce(EMBEDDING_PROFILE);
    await act(async () => root.render(<ModelProfileCard locale="en" role="EMBEDDING" initialProfile={{ ...EMBEDDING_PROFILE, remoteProcessingGrants: [] }} />));

    await click(button(container, 'Grant index processing'));
    expect(grant).toHaveBeenNthCalledWith(
      1,
      'MODEL_PROCESSING',
      expect.objectContaining({
        modelRole: 'EMBEDDING',
        modelPurpose: 'EMBEDDING_INDEX',
      }),
    );
    await click(button(container, 'Grant query processing'));
    expect(grant).toHaveBeenNthCalledWith(
      2,
      'MODEL_PROCESSING',
      expect.objectContaining({
        modelRole: 'EMBEDDING',
        modelPurpose: 'EMBEDDING_QUERY',
      }),
    );
    expect(container.querySelector('[data-testid="model-remote-granted"]')).not.toBeNull();
  });

  it('edits the Reranker candidate limit and grants only the exact RERANK purpose', async () => {
    const save = vi.spyOn(userControlClient, 'saveModelProfile').mockResolvedValue({ ...RERANKER_PROFILE, state: 'candidate' });
    const grant = vi.spyOn(dataLifecycleClient, 'grantDataUse').mockResolvedValue([]);
    vi.spyOn(userControlClient, 'modelProfile').mockResolvedValue({
      ...RERANKER_PROFILE,
      remoteProcessingGrants: ['RERANK'],
    });
    await act(async () => root.render(<ModelProfileCard locale="en" role="RERANKER" initialProfile={{ ...RERANKER_PROFILE }} />));

    expect(control<HTMLInputElement>(container, 'Candidate limit').value).toBe('50');
    expect(container.querySelector('[aria-label="Vector dimension"]')).toBeNull();
    await change(control(container, 'Candidate limit'), '32');
    await click(button(container, 'Save candidate'));
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'RERANKER',
        candidateLimit: 32,
      }),
    );

    await act(async () => root.render(<ModelProfileCard locale="en" role="RERANKER" initialProfile={RERANKER_PROFILE} />));
    await click(button(container, 'Grant remote reranking'));
    expect(grant).toHaveBeenCalledWith(
      'MODEL_PROCESSING',
      expect.objectContaining({
        modelRole: 'RERANKER',
        modelPurpose: 'RERANK',
      }),
    );
    expect(container.querySelector('[data-testid="model-remote-granted"]')).not.toBeNull();
  });

  it('polls a building vector generation and surfaces its terminal failure', async () => {
    vi.useFakeTimers();
    const failed = {
      generationId: 'generation-failed',
      profileId: EMBEDDING_PROFILE.profileId,
      profileGeneration: EMBEDDING_PROFILE.generation,
      dimension: 1536,
      expectedItemCount: 2,
      status: 'FAILED' as const,
      lastErrorCode: 'MODEL_OUTPUT_INVALID',
      createdAtMs: 1,
      activatedAtMs: null,
    };
    const status = vi
      .spyOn(userControlClient, 'vectorIndexStatus')
      .mockResolvedValueOnce({ readiness: 'BUILDING', active: null, building: null, failed: null })
      .mockResolvedValueOnce({ readiness: 'UNAVAILABLE', active: null, building: null, failed });
    await act(async () => {
      root.render(<ModelProfileCard locale="en" role="EMBEDDING" initialProfile={EMBEDDING_PROFILE} />);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(status).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="vector-index-status"]')?.textContent).toContain('Last rebuild failed: MODEL_OUTPUT_INVALID');
    vi.useRealTimers();
  });
});
