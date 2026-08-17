import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import {
  freePort,
  NOT_DETECTED_PROBE,
  PLUGIN_NOT_INSTALLED_PROBE,
  requireAgentProvider,
} from '../test-support/core-start-fixture.js';
import { startCore, type RunningCore } from './root.js';

const dataDirs: string[] = [];
const running: RunningCore[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
  while (dataDirs.length > 0) rmSync(dataDirs.pop()!, { recursive: true, force: true });
});

const CLAUDE_CODE_DETECTED_PROBE = {
  probeClaudeCode: () => Promise.resolve({
    cli: { version: '2.1.231', error: null },
    installationId: 'b65d7bf4-a68f-4a55-bc9b-c733a7b9600d',
    installationIdError: null,
  }),
};
const CLAUDE_CODE_HOOK_CONFIGURED_PROBE = {
  probeClaudeCodeHooks: () => Promise.resolve({
    configured: true,
    definitionDigest: 'sha256:claude-hook-definition',
    error: null,
  }),
};
const OPENCODE_DETECTED_PROBE = {
  probeOpenCode: () => Promise.resolve({
    cli: { version: '1.18.18', error: null },
    installationId: '773aaac8-f51e-4c35-ae65-70bc7dfae95a',
    installationIdError: null,
  }),
};
const OPENCODE_PLUGIN_CONFIGURED_PROBE = {
  probeOpenCodePlugin: () => Promise.resolve({
    configured: true,
    definitionDigest: 'sha256:opencode-plugin-definition',
    error: null,
  }),
};
const HERMES_DETECTED_PROBE = {
  probeHermes: () => Promise.resolve({
    cli: { version: '0.20.0', error: null },
    installationId: '562c2dc7-d707-44f2-9d5c-2609508cd2f4',
    installationIdError: null,
  }),
};
const HERMES_PLUGIN_CONFIGURED_PROBE = {
  probeHermesPlugin: () => Promise.resolve({
    configured: true,
    definitionDigest: 'sha256:hermes-plugin-definition',
    damaged: false,
    error: null,
  }),
};
const CLINE_DETECTED_PROBE = {
  probeCline: () => Promise.resolve({
    cli: { version: '3.0.55', error: null },
    installationId: 'ec8a5711-873e-4fd5-9bd1-41a21c31e123',
    installationIdError: null,
  }),
};
const CLINE_PLUGIN_CONFIGURED_PROBE = {
  probeClinePlugin: () => Promise.resolve({ configured: true, definitionDigest: 'sha256:cline-plugin-definition', error: null }),
};
const OPENCLAW_DETECTED_PROBE = {
  probeOpenClaw: () => Promise.resolve({
    cli: { version: '2026.7.1-2', error: null },
    installationId: '9226117c-caa4-4ad5-997e-9d8ba8e5e1c8',
    installationIdError: null,
  }),
};
const OPENCLAW_PLUGIN_CONFIGURED_PROBE = {
  probeOpenClawPlugin: () => Promise.resolve({ configured: true, definitionDigest: 'sha256:openclaw-plugin-definition', error: null }),
};

describe('root Agent adapter composition', () => {
  it('registers Claude Code with the shared binding and session port', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-claude-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      claudeCodeProbe: CLAUDE_CODE_DETECTED_PROBE,
      claudeCodeHookProbe: CLAUDE_CODE_HOOK_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'claude-code');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'CLAUDE_CODE_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('claude-code');
    if (connector === null) throw new Error('Claude Code connector was not registered');
    await expect(connector.bootstrap({
      agentType: 'claude-code',
      surfaceId: 'tui',
      connectorInstallationId: 'b65d7bf4-a68f-4a55-bc9b-c733a7b9600d',
      capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'claude-code', surfaceId: 'tui' }),
      nativeSessionId: 'claude-native-session-1',
      lifecycleSource: 'STARTUP',
    })).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'claude-code')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  it("registers OpenCode's public plugin surface with the same binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-opencode-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      openCodeProbe: OPENCODE_DETECTED_PROBE,
      openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'opencode');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'OPENCODE_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('opencode');
    if (connector === null) throw new Error('OpenCode connector was not registered');
    await expect(connector.bootstrap({
      agentType: 'opencode',
      surfaceId: 'tui',
      connectorInstallationId: '773aaac8-f51e-4c35-ae65-70bc7dfae95a',
      capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'opencode', surfaceId: 'tui' }),
      nativeSessionId: 'opencode-native-session-1',
      lifecycleSource: 'STARTUP',
    })).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'opencode')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  it("registers Hermes' public native plugin surface with the shared binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-hermes-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      hermesProbe: HERMES_DETECTED_PROBE,
      hermesPluginProbe: HERMES_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'hermes');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'HERMES_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('hermes');
    if (connector === null) throw new Error('Hermes connector was not registered');
    await expect(connector.bootstrap({
      agentType: 'hermes',
      surfaceId: 'tui',
      connectorInstallationId: '562c2dc7-d707-44f2-9d5c-2609508cd2f4',
      capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'hermes', surfaceId: 'tui' }),
      nativeSessionId: 'hermes-native-session-1',
      lifecycleSource: 'STARTUP',
    })).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'hermes')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  it("registers Cline's public plugin/session surface with the shared binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-cline-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      clineProbe: CLINE_DETECTED_PROBE,
      clinePluginProbe: CLINE_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'cline');
    expect(initial).toMatchObject({ preference: 'enabled', observed: { state: 'CONNECTING', reason: { code: 'CLINE_REBIND_REQUIRED' } } });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('cline');
    if (connector === null) throw new Error('Cline connector was not registered');
    await expect(connector.bootstrap({
      agentType: 'cline', surfaceId: 'tui',
      connectorInstallationId: 'ec8a5711-873e-4fd5-9bd1-41a21c31e123',
      capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'cline', surfaceId: 'tui' }),
      nativeSessionId: 'cline-native-session-1', lifecycleSource: 'STARTUP',
    })).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'cline')).toMatchObject({ observed: { state: 'CONNECTED', reason: null } });
  });

  it("registers OpenClaw's public IM/Gateway plugin surface with the shared binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-root-')); dataDirs.push(dataDir);
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      openClawProbe: OPENCLAW_DETECTED_PROBE,
      openClawPluginProbe: OPENCLAW_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'openclaw');
    expect(initial).toMatchObject({ preference: 'enabled', observed: { state: 'CONNECTING', reason: { code: 'OPENCLAW_REBIND_REQUIRED' } } });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('openclaw');
    if (connector === null) throw new Error('OpenClaw connector was not registered');
    await expect(connector.bootstrap({
      agentType: 'openclaw', surfaceId: 'im-gateway',
      connectorInstallationId: '9226117c-caa4-4ad5-997e-9d8ba8e5e1c8',
      capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'openclaw', surfaceId: 'im-gateway' }),
      nativeSessionId: 'agent:main:channel', lifecycleSource: 'STARTUP',
    })).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'openclaw')).toMatchObject({ observed: { state: 'CONNECTED', reason: null } });
  });
});
