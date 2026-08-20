import {
  installationAgentBindingCredentialAccountV2,
  installationBootstrapCredentialAccountV2,
  installationCredentialNamespaceV2,
} from '@sapilume/contracts/credential-account';
import { describe, expect, it } from 'vitest';

describe('installation credential namespace v2', () => {
  it('uses the exact length-framed stable installation identity preimage', () => {
    const namespace = installationCredentialNamespaceV2('00000000-0000-4000-8000-000000000001');
    expect(namespace).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(namespace).toBe('zsiXWnwI4MZEVG_csZDkA_uGutcKvdUsvj4698ZQDQw');
    expect(installationBootstrapCredentialAccountV2('00000000-0000-4000-8000-000000000001'))
      .toBe(`sapilume-v2-${namespace}`);
    expect(installationAgentBindingCredentialAccountV2('00000000-0000-4000-8000-000000000001', 'codex'))
      .toBe(`sapilume-v2-${namespace}-agent-codex`);
  });

  it('does not admit path-shaped emptiness or noncanonical Agent ids', () => {
    expect(() => installationCredentialNamespaceV2('')).toThrow('bounded installation identity');
    expect(() => installationAgentBindingCredentialAccountV2('installation', 'Claude Code'))
      .toThrow('canonical Agent type');
  });
});
