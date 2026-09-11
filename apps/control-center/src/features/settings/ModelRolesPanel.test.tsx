// @vitest-environment happy-dom

import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userControlClient } from '../../api/user-control-client';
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
    vi.spyOn(userControlClient, 'vectorIndexStatus').mockResolvedValue({
      readiness: 'UNAVAILABLE',
      active: null,
      building: null,
      failed: null,
    });
    vi.spyOn(userControlClient, 'evidenceAnswerQualificationStatus').mockResolvedValue({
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
      | ((overview: { llm: ModelProfileView | null; embedding: ModelProfileView | null; reranker: ModelProfileView | null }) => void)
      | undefined;
    vi.spyOn(userControlClient, 'modelProfilesOverview').mockReturnValue(
      new Promise((resolve) => {
        resolveOverview = resolve;
      }),
    );

    await act(async () => root.render(<ModelRolesPanel locale="en" platform={WINDOWS_PLATFORM} />));
    expect(container.textContent).toContain('Connecting to the local service…');

    await act(async () =>
      resolveOverview?.({
        llm: LLM_PROFILE,
        embedding: null,
        reranker: null,
      }),
    );
    expect(container.querySelector<HTMLInputElement>('[aria-label="Model ID"]')?.value).toBe('qwen3-production');
    expect(container.textContent).toContain('EMBEDDING');
    expect(container.textContent).toContain('RERANKER');
    expect(container.querySelector('[data-testid="model-profile-reranker"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="model-role-reranker-unconfigured"]')).toBeNull();
    expect(container.textContent).not.toContain('Connecting to the local service…');
  });

  it.each([
    { locale: 'en' as const, label: 'New credential (stored in Credential Manager only)' },
    { locale: 'zh' as const, label: '新凭据（只写入 Credential Manager）' },
  ])('uses the Windows credential owner for every model role in $locale', async ({ locale, label }) => {
    vi.spyOn(userControlClient, 'modelProfilesOverview').mockResolvedValue({ llm: null, embedding: null, reranker: null });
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
    vi.spyOn(userControlClient, 'modelProfilesOverview').mockRejectedValue(new Error('overview unavailable'));

    await act(async () => {
      root.render(<ModelRolesPanel locale="en" platform={WINDOWS_PLATFORM} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The request failed.');
  });
});
