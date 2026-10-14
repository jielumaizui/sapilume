// @vitest-environment happy-dom

import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataLifecycleClient } from '../../api/data-lifecycle-client';
import { ApiRequestTimeout } from '../../api/transport';
import { modelProfileClient } from '../../api/model-profile-client';
import { ModelProfileCard } from './ModelProfileCard';

const WINDOWS_PLATFORM = { kind: 'windows', credentialStoreLabel: 'Credential Manager' } as const;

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
  remoteProcessingGrants: [
    'COGNITION_INTERPRETATION',
    'COGNITION_CONSOLIDATION',
    'JUDGMENT_STANDARD_EXTRACTION',
    'JUDGMENT_REVIEW',
    'EXTERNAL_EVIDENCE_RELEVANCE',
    'EVIDENCE_ANSWER',
    'PROBLEM_ANALYSIS',
    'CAPABILITY_BUILD',
    'TASK_QUERY_INTERPRETATION',
    'REVIEW_QUESTION',
  ],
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
    vi.spyOn(modelProfileClient, 'evidenceAnswerQualificationStatus').mockResolvedValue({
      state: 'UNQUALIFIED',
      qualifiedModes: 0,
      executableModes: 1,
      modelIdentityKind: null,
      expiresAtMs: null,
    });
  });

  afterEach(async () => {
    if (process.platform === 'win32') {
      try {
        await act(async () => root.unmount());
      } finally {
        container.remove();
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
      return;
    }
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it.each(['en', 'zh'] as const)('tests all four P6 model purposes on the exact profile without granting real data (%s)', async (locale) => {
    const problem = vi.spyOn(modelProfileClient, 'previewProblemAnalysis').mockResolvedValue({
      kind: 'READY_RESULT',
      summary: 'Synthetic summary',
      hypotheses: [],
      claims: [],
      unknowns: [],
      counterEvidence: [],
      limits: [],
    });
    const build = vi.spyOn(modelProfileClient, 'previewCapabilityBuild').mockResolvedValue({
      kind: 'BUILT',
      title: 'Synthetic method',
      changeExplanation: 'Synthetic computation',
      nodeCount: 3,
      programCount: 1,
    });
    const query = vi.spyOn(modelProfileClient, 'previewTaskQuery').mockResolvedValue({
      promptVersion: 'task-query-interpretation-v1',
      state: 'RESOLVED',
      refs: [{ startChar: 0, endChar: 4, slot: 'TARGET' }],
    });
    const question = vi.spyOn(modelProfileClient, 'previewReviewQuestion').mockResolvedValue({
      targetVariable: 'observed outcome',
      question: { en: 'What did you observe?', zh: '你观察到了什么？' },
      evidenceRefs: ['synthetic-span'],
    });
    const grant = vi.spyOn(dataLifecycleClient, 'grantDataUse');
    await act(async () => root.render(<ModelProfileCard locale={locale} platform={WINDOWS_PLATFORM} role="LLM" initialProfile={ACTIVE_PROFILE} />));
    const labels =
      locale === 'en'
        ? ['Test problem analysis (synthetic)', 'Test capability build (synthetic)', 'Test task query (synthetic)', 'Test review question (synthetic)']
        : ['测试问题分析（合成内容）', '测试能力构建（合成内容）', '测试任务查询（合成内容）', '测试复盘提问（合成内容）'];
    const notices = [
      'Synthetic summary',
      'Synthetic method',
      locale === 'en' ? '1 original span references' : '1 个原文引用',
      locale === 'en' ? 'What did you observe?' : '你观察到了什么？',
    ];
    for (const [index, label] of labels.entries()) {
      await click(button(container, label));
      expect(container.textContent).toContain(notices[index]);
    }
    for (const preview of [problem, build, query, question]) {
      expect(preview).toHaveBeenCalledExactlyOnceWith({ profileId: 'llm-primary', expectedGeneration: 4 });
    }
    expect(grant).not.toHaveBeenCalled();
  });

  it.each(['en', 'zh'] as const)('shows a declined build and a review with no useful question (%s)', async (locale) => {
    vi.spyOn(modelProfileClient, 'previewCapabilityBuild').mockResolvedValue({ kind: 'NO_NEW_CAPABILITY', reason: 'No independent improvement' });
    vi.spyOn(modelProfileClient, 'previewReviewQuestion').mockResolvedValue({ targetVariable: 'outcome', question: null, evidenceRefs: ['synthetic-span'] });
    await act(async () => root.render(<ModelProfileCard locale={locale} platform={WINDOWS_PLATFORM} role="LLM" initialProfile={ACTIVE_PROFILE} />));
    await click(button(container, locale === 'en' ? 'Test capability build (synthetic)' : '测试能力构建（合成内容）'));
    expect(container.textContent).toContain('No independent improvement');
    await click(button(container, locale === 'en' ? 'Test review question (synthetic)' : '测试复盘提问（合成内容）'));
    expect(container.textContent).toContain(locale === 'en' ? 'no question is needed' : '无需提问');
  });

  it('discards a preview after the profile generation changes and reports a current failure', async () => {
    const old = deferred<Awaited<ReturnType<typeof modelProfileClient.previewReviewQuestion>>>();
    const preview = vi
      .spyOn(modelProfileClient, 'previewReviewQuestion')
      .mockReturnValueOnce(old.promise)
      .mockRejectedValueOnce(new Error('Preview unavailable'));
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={ACTIVE_PROFILE} />));
    await click(button(container, 'Test review question (synthetic)'));
    await act(async () =>
      root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={{ ...ACTIVE_PROFILE, generation: 5 }} />),
    );
    await act(async () => old.resolve({ targetVariable: 'outcome', question: { en: 'Obsolete question', zh: '过期问题' }, evidenceRefs: ['synthetic-span'] }));
    expect(container.textContent).not.toContain('Obsolete question');
    await click(button(container, 'Test review question (synthetic)'));
    expect(preview).toHaveBeenLastCalledWith({ profileId: 'llm-primary', expectedGeneration: 5 });
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Obsolete question');
  });

  it('renders every persisted non-secret field from the initial profile', () => {
    const markup = renderToStaticMarkup(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={ACTIVE_PROFILE} />);

    expect(markup).toContain('value="https://models.example.com/v1/chat/completions"');
    expect(markup).toContain('value="qwen3-production"');
    expect(markup).toContain('value="8192"');
    expect(markup).toContain('value="1536"');
    expect(markup).toContain('value="45000"');
    expect(markup).toContain('models.example.com:443');
    expect(markup).not.toContain('fixture-secret');
  });

  it('saves the edited candidate including the write-only credential action', async () => {
    const save = vi.spyOn(modelProfileClient, 'saveModelProfile').mockResolvedValue(CANDIDATE_PROFILE);
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={null} />));

    await change(control(container, 'Endpoint URL'), ACTIVE_PROFILE.endpointUrl);
    await change(control(container, 'Model ID'), ACTIVE_PROFILE.modelId);
    await change(control(container, 'API protocol'), 'ANTHROPIC_MESSAGES');
    await change(control(container, 'Structured output'), 'json_object');
    await change(control(container, 'Credential action'), 'set');
    await change(control(container, 'New credential (stored in Credential Manager only)'), 'fixture-secret');
    await change(control(container, 'Input budget (tokens)'), '8192');
    await change(control(container, 'Output budget (tokens)'), '1536');
    await change(control(container, 'Timeout per call (ms)'), '45000');
    await click(button(container, 'Save candidate'));

    expect(save).toHaveBeenCalledWith({
      role: 'LLM',
      endpointUrl: ACTIVE_PROFILE.endpointUrl,
      adapterKind: 'ANTHROPIC_MESSAGES',
      structuredOutput: 'json_object',
      modelId: ACTIVE_PROFILE.modelId,
      credential: { action: 'set', secret: 'fixture-secret' },
      inputBudgetTokens: 8_192,
      outputBudgetTokens: 1_536,
      timeoutMs: 45_000,
    });
    expect(container.textContent).toContain('Candidate saved.');
    expect(container.innerHTML).not.toContain('fixture-secret');
  });

  it.each([
    { role: 'LLM' as const, profile: ACTIVE_PROFILE },
    { role: 'EMBEDDING' as const, profile: EMBEDDING_PROFILE },
    { role: 'RERANKER' as const, profile: RERANKER_PROFILE },
  ])('keeps edits made after a $role save submission and advances its CAS generation', async ({ role, profile }) => {
    vi.spyOn(modelProfileClient, 'vectorIndexStatus').mockResolvedValue({ readiness: 'UNAVAILABLE', active: null, building: null, failed: null });
    const firstSave = deferred<ModelProfileView>();
    const saved = { ...profile, state: 'candidate' as const, generation: profile.generation + 1, modelId: 'submitted-model' };
    const save = vi
      .spyOn(modelProfileClient, 'saveModelProfile')
      .mockReturnValueOnce(firstSave.promise)
      .mockResolvedValueOnce({
        ...saved,
        generation: saved.generation + 1,
        modelId: 'newer-local-draft',
      });
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role={role} initialProfile={profile} />));

    await change(control(container, 'Model ID'), 'submitted-model');
    await click(button(container, 'Save candidate'));
    await change(control(container, 'Model ID'), 'newer-local-draft');
    await act(async () => firstSave.resolve(saved));

    expect(control<HTMLInputElement>(container, 'Model ID').value).toBe('newer-local-draft');
    await click(button(container, 'Save candidate'));
    expect(save).toHaveBeenNthCalledWith(2, expect.objectContaining({ role, expectedGeneration: saved.generation, modelId: 'newer-local-draft' }));
  });

  it('keeps a post-submission draft when a smoke result advances the profile generation', async () => {
    const smokeResult = deferred<ModelProfileView>();
    vi.spyOn(modelProfileClient, 'smokeModelProfile').mockReturnValue(smokeResult.promise);
    const save = vi.spyOn(modelProfileClient, 'saveModelProfile').mockResolvedValue({ ...VERIFIED_PROFILE, generation: 4, modelId: 'newer-after-smoke' });
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={CANDIDATE_PROFILE} />));

    await click(button(container, 'Test with synthetic input'));
    await change(control(container, 'Model ID'), 'newer-after-smoke');
    await act(async () => smokeResult.resolve(VERIFIED_PROFILE));

    expect(control<HTMLInputElement>(container, 'Model ID').value).toBe('newer-after-smoke');
    await click(button(container, 'Save candidate'));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ expectedGeneration: VERIFIED_PROFILE.generation, modelId: 'newer-after-smoke' }));
  });

  it('keeps a post-submission draft when activation advances the profile generation', async () => {
    const activationResult = deferred<ModelProfileView>();
    vi.spyOn(modelProfileClient, 'activateModelProfile').mockReturnValue(activationResult.promise);
    const save = vi.spyOn(modelProfileClient, 'saveModelProfile').mockResolvedValue({ ...ACTIVE_PROFILE, generation: 5, modelId: 'newer-after-activation' });
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={VERIFIED_PROFILE} />));

    await click(button(container, 'Activate'));
    await change(control(container, 'Model ID'), 'newer-after-activation');
    await act(async () => activationResult.resolve(ACTIVE_PROFILE));

    expect(control<HTMLInputElement>(container, 'Model ID').value).toBe('newer-after-activation');
    await click(button(container, 'Save candidate'));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ expectedGeneration: ACTIVE_PROFILE.generation, modelId: 'newer-after-activation' }));
  });

  it('rejects a late LLM save result after the card identity changes to Reranker', async () => {
    const obsoleteSave = deferred<ModelProfileView>();
    vi.spyOn(modelProfileClient, 'saveModelProfile').mockReturnValue(obsoleteSave.promise);
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={ACTIVE_PROFILE} />));
    await change(control(container, 'Model ID'), 'obsolete-llm-edit');
    await click(button(container, 'Save candidate'));

    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="RERANKER" initialProfile={RERANKER_PROFILE} />));
    expect(control<HTMLInputElement>(container, 'Model ID').value).toBe('rerank-v1');
    await act(async () => obsoleteSave.resolve({ ...CANDIDATE_PROFILE, generation: CANDIDATE_PROFILE.generation + 1, modelId: 'obsolete-llm-edit' }));

    expect(control<HTMLInputElement>(container, 'Model ID').value).toBe('rerank-v1');
    expect(container.textContent).not.toContain('Candidate saved.');
  });

  it('rejects a late save result after a newer external generation arrives for the same role', async () => {
    const obsoleteSave = deferred<ModelProfileView>();
    const save = vi
      .spyOn(modelProfileClient, 'saveModelProfile')
      .mockReturnValueOnce(obsoleteSave.promise)
      .mockResolvedValueOnce({ ...CANDIDATE_PROFILE, generation: 5, modelId: 'local-draft' });
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={ACTIVE_PROFILE} />));
    await change(control(container, 'Model ID'), 'local-draft');
    await click(button(container, 'Save candidate'));

    await act(async () =>
      root.render(
        <ModelProfileCard
          locale="en"
          platform={WINDOWS_PLATFORM}
          role="LLM"
          initialProfile={{ ...ACTIVE_PROFILE, generation: ACTIVE_PROFILE.generation + 2, modelId: 'external-profile' }}
        />,
      ),
    );
    await act(async () => obsoleteSave.resolve({ ...CANDIDATE_PROFILE, generation: ACTIVE_PROFILE.generation + 1, modelId: 'local-draft' }));

    expect(control<HTMLInputElement>(container, 'Model ID').value).toBe('local-draft');
    expect(container.textContent).not.toContain('Candidate saved.');
    await click(button(container, 'Save candidate'));
    expect(save).toHaveBeenNthCalledWith(2, expect.objectContaining({ expectedGeneration: ACTIVE_PROFILE.generation, modelId: 'local-draft' }));
  });

  it('keeps the newer profile command result when save and smoke return in reverse order', async () => {
    const obsoleteSave = deferred<ModelProfileView>();
    const newerSmoke = deferred<ModelProfileView>();
    const save = vi.spyOn(modelProfileClient, 'saveModelProfile').mockReturnValue(obsoleteSave.promise);
    const smoke = vi.spyOn(modelProfileClient, 'smokeModelProfile').mockReturnValue(newerSmoke.promise);
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={CANDIDATE_PROFILE} />));

    await act(async () => {
      button(container, 'Save candidate').click();
      button(container, 'Test with synthetic input').click();
      await Promise.resolve();
    });
    expect(save).toHaveBeenCalledOnce();
    expect(smoke).toHaveBeenCalledOnce();

    await act(async () => newerSmoke.resolve(VERIFIED_PROFILE));
    expect(container.textContent).toContain('Synthetic smoke passed; ready to activate.');
    await act(async () => obsoleteSave.resolve({ ...CANDIDATE_PROFILE, generation: VERIFIED_PROFILE.generation }));

    expect(container.textContent).toContain('Synthetic smoke passed; ready to activate.');
    expect(container.textContent).not.toContain('Candidate saved.');
    expect(container.querySelector('[data-testid="model-profile-state"]')?.textContent).toContain('Verified');
  });

  it('runs candidate smoke, activation and exact remote grant as one stateful workflow', async () => {
    const smoke = vi.spyOn(modelProfileClient, 'smokeModelProfile').mockResolvedValue(VERIFIED_PROFILE);
    const activate = vi.spyOn(modelProfileClient, 'activateModelProfile').mockResolvedValue(ACTIVE_PROFILE);
    const grant = vi.spyOn(dataLifecycleClient, 'grantDataUse').mockResolvedValue([]);
    const reload = vi
      .spyOn(modelProfileClient, 'modelProfileById')
      .mockResolvedValueOnce({
        ...ACTIVE_PROFILE,
        remoteProcessingGrants: ['COGNITION_INTERPRETATION'],
      })
      .mockResolvedValueOnce({
        ...ACTIVE_PROFILE,
        remoteProcessingGrants: ['COGNITION_INTERPRETATION', 'COGNITION_CONSOLIDATION'],
      })
      .mockResolvedValueOnce({
        ...ACTIVE_PROFILE,
        remoteProcessingGrants: ['COGNITION_INTERPRETATION', 'COGNITION_CONSOLIDATION', 'JUDGMENT_STANDARD_EXTRACTION'],
      })
      .mockResolvedValueOnce({
        ...ACTIVE_PROFILE,
        remoteProcessingGrants: ['COGNITION_INTERPRETATION', 'COGNITION_CONSOLIDATION', 'JUDGMENT_STANDARD_EXTRACTION', 'JUDGMENT_REVIEW'],
      })
      .mockResolvedValueOnce({
        ...ACTIVE_PROFILE,
        remoteProcessingGrants: [
          'COGNITION_INTERPRETATION',
          'COGNITION_CONSOLIDATION',
          'JUDGMENT_STANDARD_EXTRACTION',
          'JUDGMENT_REVIEW',
          'EXTERNAL_EVIDENCE_RELEVANCE',
        ],
      })
      .mockResolvedValueOnce({
        ...GRANTED_PROFILE,
        remoteProcessingGrants: GRANTED_PROFILE.remoteProcessingGrants!.filter(
          (purpose) => !['PROBLEM_ANALYSIS', 'CAPABILITY_BUILD', 'TASK_QUERY_INTERPRETATION', 'REVIEW_QUESTION'].includes(purpose),
        ),
      })
      .mockResolvedValueOnce({
        ...GRANTED_PROFILE,
        remoteProcessingGrants: GRANTED_PROFILE.remoteProcessingGrants!.filter(
          (purpose) => !['CAPABILITY_BUILD', 'TASK_QUERY_INTERPRETATION', 'REVIEW_QUESTION'].includes(purpose),
        ),
      })
      .mockResolvedValueOnce({
        ...GRANTED_PROFILE,
        remoteProcessingGrants: GRANTED_PROFILE.remoteProcessingGrants!.filter(
          (purpose) => !['TASK_QUERY_INTERPRETATION', 'REVIEW_QUESTION'].includes(purpose),
        ),
      })
      .mockResolvedValueOnce({ ...GRANTED_PROFILE, remoteProcessingGrants: GRANTED_PROFILE.remoteProcessingGrants!.filter((p) => p !== 'REVIEW_QUESTION') })
      .mockResolvedValueOnce(GRANTED_PROFILE);
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={CANDIDATE_PROFILE} />));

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
    await click(button(container, 'Grant judgment-standard extraction'));
    expect(grant).toHaveBeenNthCalledWith(
      3,
      'MODEL_PROCESSING',
      expect.objectContaining({
        modelRole: 'LLM',
        modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
      }),
    );
    await click(button(container, 'Grant judgment review'));
    expect(grant).toHaveBeenNthCalledWith(
      4,
      'MODEL_PROCESSING',
      expect.objectContaining({
        modelRole: 'LLM',
        modelPurpose: 'JUDGMENT_REVIEW',
      }),
    );
    await click(button(container, 'Grant Web evidence relevance assessment'));
    expect(grant).toHaveBeenNthCalledWith(
      5,
      'MODEL_PROCESSING',
      expect.objectContaining({
        modelRole: 'LLM',
        modelPurpose: 'EXTERNAL_EVIDENCE_RELEVANCE',
      }),
    );
    await click(button(container, 'Grant evidence answers'));
    expect(grant).toHaveBeenNthCalledWith(
      6,
      'MODEL_PROCESSING',
      expect.objectContaining({
        modelRole: 'LLM',
        modelPurpose: 'EVIDENCE_ANSWER',
      }),
    );
    await click(button(container, 'Grant problem analysis'));
    expect(grant).toHaveBeenNthCalledWith(7, 'MODEL_PROCESSING', expect.objectContaining({ modelRole: 'LLM', modelPurpose: 'PROBLEM_ANALYSIS' }));
    await click(button(container, 'Grant capability learning'));
    expect(grant).toHaveBeenNthCalledWith(8, 'MODEL_PROCESSING', expect.objectContaining({ modelRole: 'LLM', modelPurpose: 'CAPABILITY_BUILD' }));
    expect(container.querySelector('[data-testid="task-query-grant-required"]')).not.toBeNull();
    await click(button(container, 'Grant task query interpretation'));
    expect(grant).toHaveBeenNthCalledWith(9, 'MODEL_PROCESSING', expect.objectContaining({ modelRole: 'LLM', modelPurpose: 'TASK_QUERY_INTERPRETATION' }));
    expect(container.querySelector('[data-testid="review-question-grant-required"]')).not.toBeNull();
    await click(button(container, 'Grant review question wording'));
    expect(grant).toHaveBeenNthCalledWith(10, 'MODEL_PROCESSING', expect.objectContaining({ modelRole: 'LLM', modelPurpose: 'REVIEW_QUESTION' }));
    expect(reload).toHaveBeenCalledTimes(10);
    expect(container.querySelector('[data-testid="model-remote-granted"]')).not.toBeNull();
  });

  it.each([
    {
      role: 'LLM',
      label: 'Grant interpretation',
      initial: { ...GRANTED_PROFILE, remoteProcessingGrants: ['COGNITION_CONSOLIDATION', 'EVIDENCE_ANSWER'] },
      refreshed: GRANTED_PROFILE,
    },
    {
      role: 'EMBEDDING',
      label: 'Grant index processing',
      initial: { ...EMBEDDING_PROFILE, remoteProcessingGrants: ['EMBEDDING_QUERY'] },
      refreshed: EMBEDDING_PROFILE,
    },
    {
      role: 'RERANKER',
      label: 'Grant remote reranking',
      initial: RERANKER_PROFILE,
      refreshed: { ...RERANKER_PROFILE, remoteProcessingGrants: ['RERANK'] },
    },
  ] satisfies readonly { role: ModelProfileView['role']; label: string; initial: ModelProfileView; refreshed: ModelProfileView }[])(
    'keeps a newer $role draft while hydrating the granted profile',
    async ({ role, label, initial, refreshed }) => {
      vi.spyOn(modelProfileClient, 'vectorIndexStatus').mockResolvedValue({ readiness: 'UNAVAILABLE', active: null, building: null, failed: null });
      const grantResult = deferred<Awaited<ReturnType<typeof dataLifecycleClient.grantDataUse>>>();
      vi.spyOn(dataLifecycleClient, 'grantDataUse').mockReturnValue(grantResult.promise);
      vi.spyOn(modelProfileClient, 'modelProfileById').mockResolvedValue(refreshed);
      const save = vi.spyOn(modelProfileClient, 'saveModelProfile').mockResolvedValue({
        ...refreshed,
        state: 'candidate',
        generation: refreshed.generation + 1,
        modelId: 'newer-after-grant',
      });
      await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role={role} initialProfile={initial} />));

      await click(button(container, label));
      await change(control(container, 'Model ID'), 'newer-after-grant');
      await act(async () => {
        grantResult.resolve([]);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(control<HTMLInputElement>(container, 'Model ID').value).toBe('newer-after-grant');
      await click(button(container, 'Save candidate'));
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ role, expectedGeneration: refreshed.generation, modelId: 'newer-after-grant' }));
    },
  );

  it('keeps synthetic qualification separate from real-content permission', async () => {
    const qualify = vi
      .spyOn(modelProfileClient, 'qualifyEvidenceAnswer')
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
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={GRANTED_PROFILE} />));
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
    const oldStatus = deferred<Awaited<ReturnType<typeof modelProfileClient.evidenceAnswerQualificationStatus>>>();
    const currentStatus = deferred<Awaited<ReturnType<typeof modelProfileClient.evidenceAnswerQualificationStatus>>>();
    vi.mocked(modelProfileClient.evidenceAnswerQualificationStatus).mockReturnValueOnce(oldStatus.promise).mockReturnValueOnce(currentStatus.promise);
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={GRANTED_PROFILE} />));
    await act(async () =>
      root.render(
        <ModelProfileCard
          locale="en"
          platform={WINDOWS_PLATFORM}
          role="LLM"
          initialProfile={{ ...GRANTED_PROFILE, generation: GRANTED_PROFILE.generation + 1 }}
        />,
      ),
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

  it('does not let an obsolete qualification command overwrite a newer profile qualification read', async () => {
    vi.mocked(modelProfileClient.evidenceAnswerQualificationStatus)
      .mockResolvedValueOnce({
        state: 'UNQUALIFIED',
        qualifiedModes: 0,
        executableModes: 3,
        modelIdentityKind: null,
        expiresAtMs: null,
      })
      .mockResolvedValueOnce({
        state: 'QUALIFIED',
        qualifiedModes: 3,
        executableModes: 3,
        modelIdentityKind: 'IMMUTABLE_REVISION',
        expiresAtMs: null,
      });
    const obsoleteCommand = deferred<Awaited<ReturnType<typeof modelProfileClient.qualifyEvidenceAnswer>>>();
    vi.spyOn(modelProfileClient, 'qualifyEvidenceAnswer').mockReturnValue(obsoleteCommand.promise);
    await act(async () => {
      root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={GRANTED_PROFILE} />);
      await Promise.resolve();
    });

    await click(button(container, 'Qualify immutable revision'));
    await act(async () => {
      root.render(
        <ModelProfileCard
          locale="en"
          platform={WINDOWS_PLATFORM}
          role="LLM"
          initialProfile={{ ...GRANTED_PROFILE, generation: GRANTED_PROFILE.generation + 1 }}
        />,
      );
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Qualified for 3/3');

    await act(async () =>
      obsoleteCommand.resolve({
        state: 'EXPIRED',
        qualifiedModes: 0,
        executableModes: 3,
        modelIdentityKind: 'MUTABLE_ALIAS',
        expiresAtMs: 1,
      }),
    );
    expect(container.textContent).toContain('Qualified for 3/3');
    expect(container.textContent).not.toContain('qualification expired');
  });

  it('keeps a failed command visible and permits clearing an existing credential', async () => {
    const smoke = vi.spyOn(modelProfileClient, 'smokeModelProfile').mockRejectedValue(new ApiRequestTimeout('/api/v1/model-profiles/llm/smoke', true));
    const save = vi.spyOn(modelProfileClient, 'saveModelProfile').mockResolvedValue(CANDIDATE_PROFILE);
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={CANDIDATE_PROFILE} />));

    await click(button(container, 'Test with synthetic input'));
    expect(smoke).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('command outcome is unknown');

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
    vi.spyOn(modelProfileClient, 'vectorIndexStatus').mockResolvedValue({
      readiness: 'CURRENT',
      active: null,
      building: null,
      failed: null,
    });
    const rebuild = vi.spyOn(modelProfileClient, 'rebuildVectorIndex').mockResolvedValue({
      readiness: 'BUILDING',
      active: null,
      building: null,
      failed: null,
    });
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="EMBEDDING" initialProfile={EMBEDDING_PROFILE} />));
    expect(control<HTMLInputElement>(container, 'Vector dimension').value).toBe('1536');
    expect(container.querySelector('[aria-label="Input budget (tokens)"]')).toBeNull();
    await click(button(container, 'Rebuild vectors'));
    expect(rebuild).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="vector-index-status"]')?.textContent).toContain('BUILDING');
  });

  it('adopts only the newest vector read when profile generations return in reverse order', async () => {
    const older = deferred<Awaited<ReturnType<typeof modelProfileClient.vectorIndexStatus>>>();
    const newer = deferred<Awaited<ReturnType<typeof modelProfileClient.vectorIndexStatus>>>();
    const status = vi.spyOn(modelProfileClient, 'vectorIndexStatus').mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    await act(async () => {
      root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="EMBEDDING" initialProfile={EMBEDDING_PROFILE} />);
      await Promise.resolve();
    });
    await act(async () => {
      root.render(
        <ModelProfileCard
          locale="en"
          platform={WINDOWS_PLATFORM}
          role="EMBEDDING"
          initialProfile={{ ...EMBEDDING_PROFILE, generation: EMBEDDING_PROFILE.generation + 1 }}
        />,
      );
      await Promise.resolve();
    });

    expect(status).toHaveBeenCalledTimes(2);
    expect(status.mock.calls[0]?.[0]?.aborted).toBe(true);
    await act(async () => newer.resolve({ readiness: 'UNAVAILABLE', active: null, building: null, failed: null }));
    expect(container.querySelector('[data-testid="vector-index-status"]')?.textContent).toContain('UNAVAILABLE');
    await act(async () => older.resolve({ readiness: 'CURRENT', active: null, building: null, failed: null }));
    expect(container.querySelector('[data-testid="vector-index-status"]')?.textContent).toContain('UNAVAILABLE');
  });

  it('does not let a pre-rebuild vector read roll BUILDING back to an older status', async () => {
    const older = deferred<Awaited<ReturnType<typeof modelProfileClient.vectorIndexStatus>>>();
    const status = vi.spyOn(modelProfileClient, 'vectorIndexStatus').mockReturnValue(older.promise);
    vi.spyOn(modelProfileClient, 'rebuildVectorIndex').mockResolvedValue({ readiness: 'BUILDING', active: null, building: null, failed: null });
    await act(async () => {
      root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="EMBEDDING" initialProfile={EMBEDDING_PROFILE} />);
      await Promise.resolve();
    });

    await click(button(container, 'Rebuild vectors'));
    expect(status.mock.calls[0]?.[0]?.aborted).toBe(true);
    expect(container.querySelector('[data-testid="vector-index-status"]')?.textContent).toContain('BUILDING');
    await act(async () => older.resolve({ readiness: 'CURRENT', active: null, building: null, failed: null }));
    expect(container.querySelector('[data-testid="vector-index-status"]')?.textContent).toContain('BUILDING');
  });

  it('does not let an obsolete rebuild result overwrite a newer profile generation status', async () => {
    const obsoleteRebuild = deferred<Awaited<ReturnType<typeof modelProfileClient.rebuildVectorIndex>>>();
    const status = vi
      .spyOn(modelProfileClient, 'vectorIndexStatus')
      .mockResolvedValueOnce({ readiness: 'UNAVAILABLE', active: null, building: null, failed: null })
      .mockResolvedValueOnce({ readiness: 'CURRENT', active: null, building: null, failed: null });
    vi.spyOn(modelProfileClient, 'rebuildVectorIndex').mockReturnValue(obsoleteRebuild.promise);
    await act(async () => {
      root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="EMBEDDING" initialProfile={EMBEDDING_PROFILE} />);
      await Promise.resolve();
    });
    await click(button(container, 'Rebuild vectors'));

    await act(async () => {
      root.render(
        <ModelProfileCard
          locale="en"
          platform={WINDOWS_PLATFORM}
          role="EMBEDDING"
          initialProfile={{ ...EMBEDDING_PROFILE, generation: EMBEDDING_PROFILE.generation + 1 }}
        />,
      );
      await Promise.resolve();
    });
    expect(status).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="vector-index-status"]')?.textContent).toContain('CURRENT');

    await act(async () => obsoleteRebuild.resolve({ readiness: 'BUILDING', active: null, building: null, failed: null }));
    expect(container.querySelector('[data-testid="vector-index-status"]')?.textContent).toContain('CURRENT');
  });

  it('does not let an in-flight vector poll overwrite a newer rebuild result', async () => {
    vi.useFakeTimers();
    const obsoletePoll = deferred<Awaited<ReturnType<typeof modelProfileClient.vectorIndexStatus>>>();
    const status = vi
      .spyOn(modelProfileClient, 'vectorIndexStatus')
      .mockResolvedValueOnce({ readiness: 'BUILDING', active: null, building: null, failed: null })
      .mockReturnValueOnce(obsoletePoll.promise);
    vi.spyOn(modelProfileClient, 'rebuildVectorIndex').mockResolvedValue({ readiness: 'BUILDING', active: null, building: null, failed: null });
    await act(async () => {
      root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="EMBEDDING" initialProfile={EMBEDDING_PROFILE} />);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(status).toHaveBeenCalledTimes(2);

    await act(async () => {
      button(container, 'Rebuild vectors').click();
      await Promise.resolve();
    });
    expect(status.mock.calls[1]?.[0]?.aborted).toBe(true);
    await act(async () => obsoletePoll.resolve({ readiness: 'CURRENT', active: null, building: null, failed: null }));
    expect(container.querySelector('[data-testid="vector-index-status"]')?.textContent).toContain('BUILDING');
  });

  it('aborts an in-flight vector read and ignores its late result after unmount', async () => {
    const pending = deferred<Awaited<ReturnType<typeof modelProfileClient.vectorIndexStatus>>>();
    const status = vi.spyOn(modelProfileClient, 'vectorIndexStatus').mockReturnValue(pending.promise);
    await act(async () => {
      root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="EMBEDDING" initialProfile={EMBEDDING_PROFILE} />);
      await Promise.resolve();
    });

    await act(async () => root.unmount());
    expect(status.mock.calls[0]?.[0]?.aborted).toBe(true);
    await act(async () => pending.resolve({ readiness: 'CURRENT', active: null, building: null, failed: null }));
    expect(container.textContent).toBe('');
    root = createRoot(container);
  });

  it('keeps Embedding Index and Query as two explicit exact grants', async () => {
    vi.spyOn(modelProfileClient, 'vectorIndexStatus').mockResolvedValue({
      readiness: 'UNAVAILABLE',
      active: null,
      building: null,
      failed: null,
    });
    const grant = vi.spyOn(dataLifecycleClient, 'grantDataUse').mockResolvedValue([]);
    vi.spyOn(modelProfileClient, 'modelProfileById')
      .mockResolvedValueOnce({ ...EMBEDDING_PROFILE, remoteProcessingGrants: ['EMBEDDING_INDEX'] })
      .mockResolvedValueOnce(EMBEDDING_PROFILE);
    await act(async () =>
      root.render(
        <ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="EMBEDDING" initialProfile={{ ...EMBEDDING_PROFILE, remoteProcessingGrants: [] }} />,
      ),
    );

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

  it.each(['LLM', 'EMBEDDING', 'RERANKER'] as const)('grants exact evaluation use to a verified %s without activating it', async (role) => {
    const base = role === 'LLM' ? VERIFIED_PROFILE : role === 'EMBEDDING' ? EMBEDDING_PROFILE : RERANKER_PROFILE;
    const verified = { ...base, state: 'verified' as const, remoteProcessingGrants: [] };
    const grant = vi.spyOn(dataLifecycleClient, 'grantDataUse').mockResolvedValue([]);
    vi.spyOn(modelProfileClient, 'modelProfileById').mockResolvedValue({ ...verified, remoteProcessingGrants: ['EVOLUTION_EVALUATION'] });
    if (role === 'EMBEDDING') {
      vi.spyOn(modelProfileClient, 'vectorIndexStatus').mockResolvedValue({ readiness: 'UNAVAILABLE', active: null, building: null, failed: null });
    }
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role={role} initialProfile={verified} />));
    expect(container.querySelector('[data-testid="model-evolution-evaluation-grant-required"]')).not.toBeNull();
    await click(button(container, 'Grant evaluation'));
    expect(grant).toHaveBeenCalledWith(
      'MODEL_PROCESSING',
      expect.objectContaining({ modelRole: role, modelPurpose: 'EVOLUTION_EVALUATION', profileGeneration: verified.generation }),
    );
    expect(container.querySelector('[data-testid="model-evolution-evaluation-grant-required"]')).toBeNull();
    expect(container.querySelector('[data-testid="model-profile-state"]')?.textContent).toContain('Verified');
  });

  it('offers a separate proposal grant only for a verified LLM', async () => {
    const verified = { ...VERIFIED_PROFILE, state: 'verified' as const, remoteProcessingGrants: [] };
    const grant = vi.spyOn(dataLifecycleClient, 'grantDataUse').mockResolvedValue([]);
    vi.spyOn(modelProfileClient, 'modelProfileById').mockResolvedValue({ ...verified, remoteProcessingGrants: ['EVOLUTION_PROPOSAL'] });
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="LLM" initialProfile={verified} />));
    expect(container.querySelector('[data-testid="model-evolution-proposal-grant-required"]')).not.toBeNull();
    await click(button(container, 'Grant proposal generation'));
    expect(grant).toHaveBeenCalledWith(
      'MODEL_PROCESSING',
      expect.objectContaining({
        modelRole: 'LLM',
        modelPurpose: 'EVOLUTION_PROPOSAL',
        profileGeneration: verified.generation,
      }),
    );
    expect(container.querySelector('[data-testid="model-evolution-proposal-grant-required"]')).toBeNull();
  });

  it('edits the Reranker candidate limit and grants only the exact RERANK purpose', async () => {
    const save = vi.spyOn(modelProfileClient, 'saveModelProfile').mockResolvedValue({ ...RERANKER_PROFILE, state: 'candidate' });
    const grant = vi.spyOn(dataLifecycleClient, 'grantDataUse').mockResolvedValue([]);
    vi.spyOn(modelProfileClient, 'modelProfileById').mockResolvedValue({
      ...RERANKER_PROFILE,
      generation: RERANKER_PROFILE.generation + 1,
      remoteProcessingGrants: ['RERANK'],
    });
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="RERANKER" initialProfile={{ ...RERANKER_PROFILE }} />));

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

    await act(async () =>
      root.render(
        <ModelProfileCard
          locale="en"
          platform={WINDOWS_PLATFORM}
          role="RERANKER"
          initialProfile={{ ...RERANKER_PROFILE, generation: RERANKER_PROFILE.generation + 1 }}
        />,
      ),
    );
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

  it.each(['LLM', 'EMBEDDING'] as const)('surfaces a current %s status read failure and clears it when the card identity changes', async (role) => {
    const status = role === 'LLM' ? vi.mocked(modelProfileClient.evidenceAnswerQualificationStatus) : vi.spyOn(modelProfileClient, 'vectorIndexStatus');
    status.mockRejectedValueOnce(new ApiRequestTimeout(role === 'LLM' ? '/api/v1/evidence-answer/qualification' : '/api/v1/vector-index', false));
    await act(async () =>
      root.render(
        <ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role={role} initialProfile={role === 'LLM' ? ACTIVE_PROFILE : EMBEDDING_PROFILE} />,
      ),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The read timed out');
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="RERANKER" initialProfile={RERANKER_PROFILE} />));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('reports a vector poll transport failure and cancels further polling when the card changes role', async () => {
    vi.useFakeTimers();
    const status = vi
      .spyOn(modelProfileClient, 'vectorIndexStatus')
      .mockResolvedValueOnce({ readiness: 'BUILDING', active: null, building: null, failed: null })
      .mockRejectedValueOnce(new ApiRequestTimeout('/api/v1/vector-index', false));
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="EMBEDDING" initialProfile={EMBEDDING_PROFILE} />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(status).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The read timed out');
    await act(async () => root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="RERANKER" initialProfile={RERANKER_PROFILE} />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(status).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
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
      .spyOn(modelProfileClient, 'vectorIndexStatus')
      .mockResolvedValueOnce({ readiness: 'BUILDING', active: null, building: null, failed: null })
      .mockResolvedValueOnce({ readiness: 'UNAVAILABLE', active: null, building: null, failed });
    await act(async () => {
      root.render(<ModelProfileCard locale="en" platform={WINDOWS_PLATFORM} role="EMBEDDING" initialProfile={EMBEDDING_PROFILE} />);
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
