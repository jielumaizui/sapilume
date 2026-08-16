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
});
