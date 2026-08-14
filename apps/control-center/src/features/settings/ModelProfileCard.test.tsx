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
  inputBudgetTokens: 8_192,
  outputBudgetTokens: 1_536,
  timeoutMs: 45_000,
  capabilityFingerprint: 'sha256:capability',
  state: 'active',
  generation: 4,
  verifiedAtMs: 1_725_000_000_000,
  remoteProcessingGranted: false,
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
  remoteProcessingGranted: true,
};

function control<T extends HTMLInputElement | HTMLSelectElement>(
  container: HTMLElement,
  label: string,
): T {
  const element = container.querySelector<T>(`[aria-label="${label}"]`);
  if (element === null) throw new Error(`missing control: ${label}`);
  return element;
}

async function change(
  element: HTMLInputElement | HTMLSelectElement,
  value: string,
): Promise<void> {
  await act(async () => {
    const prototype = element instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', {
      bubbles: true,
    }));
  });
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll('button')]
    .find((candidate) => candidate.textContent?.trim() === label);
  if (match === undefined) throw new Error(`missing button: ${label}`);
  return match;
}

async function click(element: HTMLButtonElement): Promise<void> {
  await act(async () => {
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('ModelProfileCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders every persisted non-secret field from the initial profile', () => {
    const markup = renderToStaticMarkup(
      <ModelProfileCard locale="en" initialProfile={ACTIVE_PROFILE} />,
    );

    expect(markup).toContain('value="https://models.example.com/v1/chat/completions"');
    expect(markup).toContain('value="qwen3-production"');
    expect(markup).toContain('value="8192"');
    expect(markup).toContain('value="1536"');
    expect(markup).toContain('value="45000"');
    expect(markup).toContain('models.example.com:443');
    expect(markup).not.toContain('fixture-secret');
  });

  it('saves the edited candidate including the write-only credential action', async () => {
    const save = vi.spyOn(userControlClient, 'saveLlmModelProfile')
      .mockResolvedValue(CANDIDATE_PROFILE);
    await act(async () => root.render(
      <ModelProfileCard locale="en" initialProfile={null} />,
    ));

    await change(control(container, 'Endpoint URL'), ACTIVE_PROFILE.endpointUrl);
    await change(control(container, 'Model ID'), ACTIVE_PROFILE.modelId);
    await change(control(container, 'Credential action'), 'set');
    await change(control(container, 'New credential (stored in Keychain only)'), 'fixture-secret');
    await change(control(container, 'Input budget (tokens)'), '8192');
    await change(control(container, 'Output budget (tokens)'), '1536');
    await change(control(container, 'Timeout per call (ms)'), '45000');
    await click(button(container, 'Save candidate'));

    expect(save).toHaveBeenCalledWith({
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
    const smoke = vi.spyOn(userControlClient, 'smokeLlmModelProfile')
      .mockResolvedValue(VERIFIED_PROFILE);
    const activate = vi.spyOn(userControlClient, 'activateLlmModelProfile')
      .mockResolvedValue(ACTIVE_PROFILE);
    const grant = vi.spyOn(dataLifecycleClient, 'grantDataUse').mockResolvedValue([]);
    const reload = vi.spyOn(userControlClient, 'llmModelProfile')
      .mockResolvedValue(GRANTED_PROFILE);
    await act(async () => root.render(
      <ModelProfileCard locale="en" initialProfile={CANDIDATE_PROFILE} />,
    ));

    await click(button(container, 'Test with synthetic input'));
    expect(smoke).toHaveBeenCalledWith({ profileId: 'llm-primary', expectedGeneration: 2 });
    expect(container.textContent).toContain('Synthetic smoke passed; ready to activate.');

    await click(button(container, 'Activate'));
    expect(activate).toHaveBeenCalledWith({ profileId: 'llm-primary', expectedGeneration: 3 });
    expect(container.textContent).toContain('Profile activated.');

    await click(button(container, 'Grant model processing'));
    expect(grant).toHaveBeenCalledWith('MODEL_PROCESSING', {
      processingLocation: 'REMOTE',
      providerId: 'llm-primary',
      profileGeneration: 4,
      modelRole: 'LLM',
      modelPurpose: 'COGNITION_INTERPRETATION',
      destinationFingerprint: `sha256:${'d'.repeat(64)}`,
    });
    expect(reload).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="model-remote-granted"]')).not.toBeNull();
  });

  it('keeps a failed command visible and permits clearing an existing credential', async () => {
    const smoke = vi.spyOn(userControlClient, 'smokeLlmModelProfile')
      .mockRejectedValue(new Error('synthetic failure'));
    const save = vi.spyOn(userControlClient, 'saveLlmModelProfile')
      .mockResolvedValue(CANDIDATE_PROFILE);
    await act(async () => root.render(
      <ModelProfileCard locale="en" initialProfile={CANDIDATE_PROFILE} />,
    ));

    await click(button(container, 'Test with synthetic input'));
    expect(smoke).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'The change was not saved.',
    );

    await change(control(container, 'Credential action'), 'clear');
    await click(button(container, 'Save candidate'));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      profileId: 'llm-primary',
      expectedGeneration: 2,
      credential: { action: 'clear' },
    }));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
