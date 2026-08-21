import { describe, expect, it } from 'vitest';
import { HERMES_COMPATIBILITY_POLICY, hermesObservedState } from './hermes-observation.js';

const detected = {
  cli: { version: '0.20.0', error: null },
  installationId: 'installation-1',
  installationIdError: null,
} as const;
const plugin = {
  configured: true,
  definitionDigest: 'sha256:plugin-definition',
  damaged: false,
  error: null,
} as const;
const binding = {
  bindingId: 'binding-1',
  agentRegistrationId: 'registration-1',
  agentInstallationId: 'installation-1',
  keychainAccount: 'account-1',
  secretHash: 'hash-1',
  observedPluginDefinitionDigest: 'sha256:plugin-definition',
  status: 'active' as const,
};

describe('hermesObservedState', () => {
  it('distinguishes absent, unsupported, damaged, rebind, detached and connected native plugin states', () => {
    expect(
      hermesObservedState({ ...detected, cli: { version: null, error: null } }, plugin, HERMES_COMPATIBILITY_POLICY, {
        binding: null,
        session: null,
      }),
    ).toMatchObject({ state: 'WAITING_FOR_AGENT', reason: { code: 'HERMES_NOT_FOUND' } });
    expect(
      hermesObservedState({ ...detected, cli: { version: '0.19.9', error: null } }, plugin, HERMES_COMPATIBILITY_POLICY, { binding: null, session: null }),
    ).toMatchObject({ state: 'INCOMPATIBLE', reason: { code: 'HERMES_VERSION_UNSUPPORTED' } });
    expect(
      hermesObservedState(detected, { ...plugin, configured: false, damaged: true }, HERMES_COMPATIBILITY_POLICY, {
        binding: null,
        session: null,
      }),
    ).toMatchObject({ state: 'ERROR', reason: { code: 'HERMES_PLUGIN_DAMAGED' } });
    expect(hermesObservedState(detected, plugin, HERMES_COMPATIBILITY_POLICY, { binding: null, session: null })).toMatchObject({
      state: 'CONNECTING',
      reason: { code: 'HERMES_REBIND_REQUIRED' },
    });
    expect(hermesObservedState(detected, plugin, HERMES_COMPATIBILITY_POLICY, { binding, session: null })).toMatchObject({ state: 'DETACHED', reason: null });
    expect(
      hermesObservedState(detected, plugin, HERMES_COMPATIBILITY_POLICY, {
        binding,
        session: {
          agentSessionId: 'session-1',
          agentRegistrationId: 'registration-1',
          connectorInstallationId: 'installation-1',
          generation: 1,
          activeNativeSessionIds: ['native-1'],
          closed: false,
        },
      }),
    ).toMatchObject({ state: 'CONNECTED', reason: null });
  });

  it('does not conceal probe failures or a plugin-definition mismatch', () => {
    expect(
      hermesObservedState({ ...detected, installationIdError: 'unreadable' }, plugin, HERMES_COMPATIBILITY_POLICY, {
        binding,
        session: null,
      }),
    ).toMatchObject({ state: 'ERROR', reason: { code: 'HERMES_PROBE_FAILED' } });
    expect(
      hermesObservedState(detected, { ...plugin, definitionDigest: 'sha256:other' }, HERMES_COMPATIBILITY_POLICY, {
        binding,
        session: null,
      }),
    ).toMatchObject({ state: 'CONNECTING', reason: { code: 'HERMES_PLUGIN_DAMAGED' } });
  });
});
