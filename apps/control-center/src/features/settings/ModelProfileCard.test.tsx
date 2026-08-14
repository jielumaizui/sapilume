import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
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

describe('ModelProfileCard', () => {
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
});
