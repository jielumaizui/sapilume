import { describe, expect, it } from 'vitest';
import { openCodeObservedState, OPENCODE_COMPATIBILITY_POLICY } from './opencode-observation.js';

const detected = {
  cli: { version: '1.18.18', error: null },
  installationId: 'installation-1',
  installationIdError: null,
} as const;
const plugin = {
  configured: true,
  definitionDigest: 'sha256:plugin-definition',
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

describe('openCodeObservedState', () => {
  it('distinguishes unavailable, incompatible, repair, rebind, and active native TUI states', () => {
    expect(
      openCodeObservedState({ ...detected, cli: { version: null, error: null } }, plugin, OPENCODE_COMPATIBILITY_POLICY, { binding: null, session: null }),
    ).toMatchObject({ state: 'WAITING_FOR_AGENT', reason: { code: 'OPENCODE_NOT_FOUND' } });
    expect(
      openCodeObservedState({ ...detected, cli: { version: '1.18.17', error: null } }, plugin, OPENCODE_COMPATIBILITY_POLICY, { binding: null, session: null }),
    ).toMatchObject({ state: 'INCOMPATIBLE', reason: { code: 'OPENCODE_VERSION_UNSUPPORTED' } });
    expect(
      openCodeObservedState(detected, { configured: true, definitionDigest: null, error: null }, OPENCODE_COMPATIBILITY_POLICY, {
        binding: null,
        session: null,
      }),
    ).toMatchObject({ state: 'ERROR', reason: { code: 'OPENCODE_PLUGIN_DAMAGED' } });
    expect(openCodeObservedState(detected, plugin, OPENCODE_COMPATIBILITY_POLICY, { binding: null, session: null })).toMatchObject({
      state: 'CONNECTING',
      reason: { code: 'OPENCODE_REBIND_REQUIRED' },
    });
    expect(openCodeObservedState(detected, plugin, OPENCODE_COMPATIBILITY_POLICY, { binding, session: null })).toMatchObject({
      state: 'DETACHED',
      reason: null,
    });
    expect(
      openCodeObservedState(detected, plugin, OPENCODE_COMPATIBILITY_POLICY, {
        binding,
        session: {
          agentSessionId: 'session-1',
          agentRegistrationId: 'registration-1',
          connectorInstallationId: 'installation-1',
          generation: 1,
          activeNativeSessionIds: ['native-session-1'],
          closed: false,
        },
      }),
    ).toMatchObject({ state: 'CONNECTED', reason: null });
  });

  it('fails closed when the observed installation or plugin is inconsistent', () => {
    expect(
      openCodeObservedState({ ...detected, installationIdError: 'identity unreadable' }, plugin, OPENCODE_COMPATIBILITY_POLICY, { binding, session: null }),
    ).toMatchObject({ state: 'ERROR', reason: { code: 'OPENCODE_PROBE_FAILED' } });
    expect(
      openCodeObservedState({ ...detected, installationId: 'other-installation' }, plugin, OPENCODE_COMPATIBILITY_POLICY, { binding, session: null }),
    ).toMatchObject({ state: 'REBIND_REQUIRED', reason: { code: 'BINDING_CONFLICT' } });
    expect(
      openCodeObservedState({ ...detected, installationId: null }, plugin, OPENCODE_COMPATIBILITY_POLICY, {
        binding,
        session: null,
      }),
    ).toMatchObject({ state: 'ERROR', reason: { code: 'OPENCODE_PLUGIN_DAMAGED' } });
    expect(
      openCodeObservedState(detected, { ...plugin, definitionDigest: 'sha256:other-definition' }, OPENCODE_COMPATIBILITY_POLICY, { binding, session: null }),
    ).toMatchObject({ state: 'CONNECTING', reason: { code: 'OPENCODE_PLUGIN_DAMAGED' } });
  });
});
