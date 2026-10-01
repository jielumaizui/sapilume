// @vitest-environment happy-dom

import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelProfileClient } from '../../api/model-profile-client';
import { ModelRolesPanel } from './ModelRolesPanel';

const WINDOWS_PLATFORM = { kind: 'windows', credentialStoreLabel: 'Credential Manager' } as const;

const LLM_PROFILE: ModelProfileView = {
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
  remoteProcessingGrants: ['COGNITION_INTERPRETATION'],
  createdAtMs: 1_724_000_000_000,
  updatedAtMs: 1_725_000_000_000,
};

describe('ModelRolesPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.spyOn(modelProfileClient, 'vectorIndexStatus').mockResolvedValue({
      readiness: 'UNAVAILABLE',
      active: null,
      building: null,
      failed: null,
    });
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
        vi.restoreAllMocks();
      }
      return;
    }
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('shows loading until the real three-role overview hydrates all cards', async () => {
    let resolveOverview:
      | ((overview: {
          llm: { active: ModelProfileView | null; backups: ModelProfileView[] };
          embedding: { active: ModelProfileView | null; backups: ModelProfileView[] };
          reranker: { active: ModelProfileView | null; backups: ModelProfileView[] };
        }) => void)
      | undefined;
    vi.spyOn(modelProfileClient, 'modelProfilesOverview').mockReturnValue(
      new Promise((resolve) => {
        resolveOverview = resolve;
      }),
    );

    await act(async () => root.render(<ModelRolesPanel locale="en" platform={WINDOWS_PLATFORM} />));
    expect(container.textContent).toContain('Connecting to the local service…');

    await act(async () =>
      resolveOverview?.({
        llm: { active: LLM_PROFILE, backups: [] },
        embedding: { active: null, backups: [] },
        reranker: { active: null, backups: [] },
      }),
    );
    expect(container.querySelector<HTMLInputElement>('[aria-label="Model ID"]')?.value).toBe('qwen3-production');
    expect(container.textContent).toContain('EMBEDDING');
    expect(container.textContent).toContain('RERANKER');
    expect(container.querySelector('[data-testid="model-profile-reranker"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="model-role-reranker-unconfigured"]')).toBeNull();
    expect(container.textContent).not.toContain('Connecting to the local service…');
  });

  it('shows active A and backup B separately without replacing the production card', async () => {
    vi.spyOn(modelProfileClient, 'modelProfilesOverview').mockResolvedValue({
      llm: { active: LLM_PROFILE, backups: [{ ...LLM_PROFILE, profileId: 'llm-backup', modelId: 'backup-model', state: 'verified' }] },
      embedding: { active: null, backups: [] },
      reranker: { active: null, backups: [] },
    });
    await act(async () => root.render(<ModelRolesPanel locale="en" platform={WINDOWS_PLATFORM} />));
    expect(container.querySelector<HTMLInputElement>('[data-testid="model-profile-llm"] [aria-label="Model ID"]')?.value).toBe('qwen3-production');
    expect(container.querySelector<HTMLInputElement>('[data-testid="model-profile-llm-backup-0"] [aria-label="Model ID"]')?.value).toBe('backup-model');
    expect(container.querySelector('[data-testid="model-profile-llm-backup-0"]')?.textContent).toContain('Remove backup');
    expect(container.textContent).toContain('Add backup model');
  });

  it('opens a second backup slot and removes only the selected unused backup', async () => {
    const backup = { ...LLM_PROFILE, profileId: 'llm-backup', modelId: 'backup-model', state: 'verified' as const };
    vi.spyOn(modelProfileClient, 'modelProfilesOverview')
      .mockResolvedValueOnce({
        llm: { active: LLM_PROFILE, backups: [backup] },
        embedding: { active: null, backups: [] },
        reranker: { active: null, backups: [] },
      })
      .mockResolvedValue({ llm: { active: LLM_PROFILE, backups: [] }, embedding: { active: null, backups: [] }, reranker: { active: null, backups: [] } });
    const remove = vi.spyOn(modelProfileClient, 'removeModelProfile').mockResolvedValue();
    await act(async () => root.render(<ModelRolesPanel locale="en" platform={WINDOWS_PLATFORM} />));
    await act(async () => {
      [...container.querySelectorAll('button')].find((button) => button.textContent === 'Add backup model')?.click();
    });
    expect(container.querySelector('[data-testid="model-profile-llm-new-backup"]')).not.toBeNull();
    await act(async () => {
      [...container.querySelectorAll('[data-testid="model-profile-llm-backup-0"] button')]
        .find((button) => button.textContent === 'Remove backup')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(remove).toHaveBeenCalledWith('LLM', backup.profileId, backup.generation);
    expect(container.querySelector('[data-testid="model-profile-llm-backup-0"]')).toBeNull();
    expect(container.querySelector('[data-testid="model-profile-llm"]')).not.toBeNull();
  });

  it('keeps the first backup in the primary card when no LLM is active and bounds the slot at two backups', async () => {
    const first = { ...LLM_PROFILE, profileId: 'first-backup', state: 'candidate' as const };
    const second = { ...LLM_PROFILE, profileId: 'second-backup', state: 'verified' as const };
    vi.spyOn(modelProfileClient, 'modelProfilesOverview').mockResolvedValue({
      llm: { active: null, backups: [first, second] },
      embedding: { active: null, backups: [] },
      reranker: { active: null, backups: [] },
    });
    await act(async () => root.render(<ModelRolesPanel locale="en" platform={WINDOWS_PLATFORM} />));
    expect(container.textContent).toContain('No language model is active.');
    expect(container.querySelector<HTMLInputElement>('[data-testid="model-profile-llm"] [aria-label="Model ID"]')?.value).toBe(first.modelId);
    expect(container.querySelector('[data-testid="model-profile-llm"]')?.textContent).toContain('Remove backup');
    expect(container.querySelector<HTMLInputElement>('[data-testid="model-profile-llm-backup-1"] [aria-label="Model ID"]')?.value).toBe(second.modelId);
    expect(container.textContent).not.toContain('Add backup model');
  });

  it.each([
    { locale: 'en' as const, noActive: 'No language model is active.', add: 'Add backup model' },
    { locale: 'zh' as const, noActive: '当前没有生效的语言模型。', add: '添加备用模型' },
  ])('offers the second backup slot in $locale while the first waits for activation', async ({ locale, noActive, add }) => {
    const backup = { ...LLM_PROFILE, profileId: 'first-backup', state: 'verified' as const };
    vi.spyOn(modelProfileClient, 'modelProfilesOverview').mockResolvedValue({
      llm: { active: null, backups: [backup] },
      embedding: { active: null, backups: [] },
      reranker: { active: null, backups: [] },
    });
    await act(async () => root.render(<ModelRolesPanel locale={locale} platform={WINDOWS_PLATFORM} />));
    expect(
      container.querySelector<HTMLInputElement>(`[data-testid="model-profile-llm"] [aria-label="${locale === 'zh' ? '模型 ID' : 'Model ID'}"]`)?.value,
    ).toBe(backup.modelId);
    expect(container.textContent).toContain(noActive);
    expect(container.textContent).toContain(add);
    await act(async () => {
      [...container.querySelectorAll('button')].find((button) => button.textContent === add)?.click();
    });
    expect(container.querySelector('[data-testid="model-profile-llm-new-backup"]')).not.toBeNull();
  });

  it.each([
    { locale: 'en' as const, label: 'New credential (stored in Credential Manager only)' },
    { locale: 'zh' as const, label: '新凭据（只写入 Credential Manager）' },
  ])('uses the Windows credential owner for every model role in $locale', async ({ locale, label }) => {
    vi.spyOn(modelProfileClient, 'modelProfilesOverview').mockResolvedValue({
      llm: { active: null, backups: [] },
      embedding: { active: null, backups: [] },
      reranker: { active: null, backups: [] },
    });
    await act(async () => root.render(<ModelRolesPanel locale={locale} platform={WINDOWS_PLATFORM} />));

    const selectors = [...container.querySelectorAll<HTMLSelectElement>('[aria-label="Credential action"], [aria-label="凭据操作"]')];
    expect(selectors).toHaveLength(3);
    for (const selector of selectors) {
      await act(async () => {
        selector.value = 'set';
        selector.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }

    expect(container.querySelectorAll(`[aria-label="${label}"]`)).toHaveLength(3);
    expect(container.textContent).not.toMatch(/Keychain|钥匙串/u);
  });

  it('renders a command error when the overview request fails', async () => {
    vi.spyOn(modelProfileClient, 'modelProfilesOverview').mockRejectedValue(new Error('overview unavailable'));

    await act(async () => {
      root.render(<ModelRolesPanel locale="en" platform={WINDOWS_PLATFORM} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The request failed.');
  });
});
