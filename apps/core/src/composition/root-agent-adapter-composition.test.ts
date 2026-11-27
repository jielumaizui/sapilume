import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_BINDING_CREDENTIAL_SERVICE, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessHermesCliRunner } from '../adapters/hermes/hermes-cli.js';
import { processOpenClawCommandRunner } from '../adapters/openclaw/openclaw-cli.js';
import { OPENCLAW_PLUGIN_ID } from '../adapters/openclaw/openclaw-plugin-definition.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { freePort, requireAgentProvider } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { managedAgentPaths, resolveWindowsInstallLayout } from './install-layout.js';
import { codexPluginTemplatesDir } from './paths.js';
import { createProductionLifecycleExternalEffects } from './production-lifecycle-external-effects.js';
import { type RunningCore, startCore } from './root.js';

const dataDirs: string[] = [];
const running: RunningCore[] = [];

beforeEach(() => {
  if (process.platform !== 'win32') return;
  const profiles = mkdtempSync(join(tmpdir(), 'sapilume-root-agent-profiles-'));
  dataDirs.push(profiles);
  for (const [key, value] of Object.entries({
    CODEX_HOME: join(profiles, 'codex'),
    CLAUDE_CONFIG_DIR: join(profiles, 'claude'),
    OPENCODE_CONFIG_DIR: join(profiles, 'opencode'),
    HERMES_HOME: join(profiles, 'hermes'),
    CLINE_HOME: join(profiles, 'cline'),
    OPENCLAW_STATE_DIR: join(profiles, 'openclaw'),
    OPENCLAW_CONFIG_PATH: join(profiles, 'openclaw', 'openclaw.json'),
  }))
    vi.stubEnv(key, value);
});

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of running.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const dataDir of dataDirs.splice(0).reverse()) {
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  vi.unstubAllEnvs();
  if (failures.length > 0) throw new AggregateError(failures, 'root Agent adapter fixture cleanup failed');
});

const CLAUDE_CODE_DETECTED_PROBE = {
  probeClaudeCode: () =>
    Promise.resolve({
      cli: { version: '2.1.231', error: null },
      installationId: 'b65d7bf4-a68f-4a55-bc9b-c733a7b9600d',
      installationIdError: null,
    }),
};
const CLAUDE_CODE_HOOK_CONFIGURED_PROBE = {
  probeClaudeCodeHooks: () =>
    Promise.resolve({
      configured: true,
      definitionDigest: 'sha256:claude-hook-definition',
      error: null,
    }),
};
const OPENCODE_DETECTED_PROBE = {
  probeOpenCode: () =>
    Promise.resolve({
      cli: { version: '1.18.18', error: null },
      installationId: '773aaac8-f51e-4c35-ae65-70bc7dfae95a',
      installationIdError: null,
    }),
};
const OPENCODE_PLUGIN_CONFIGURED_PROBE = {
  probeOpenCodePlugin: () =>
    Promise.resolve({
      configured: true,
      definitionDigest: 'sha256:opencode-plugin-definition',
      error: null,
    }),
};
const HERMES_DETECTED_PROBE = {
  probeHermes: () =>
    Promise.resolve({
      cli: { version: '0.22.0', error: null },
      installationId: '562c2dc7-d707-44f2-9d5c-2609508cd2f4',
      installationIdError: null,
    }),
};
const HERMES_PLUGIN_CONFIGURED_PROBE = {
  probeHermesPlugin: () =>
    Promise.resolve({
      configured: true,
      definitionDigest: 'sha256:hermes-plugin-definition',
      damaged: false,
      error: null,
    }),
};
const CLINE_DETECTED_PROBE = {
  probeCline: () =>
    Promise.resolve({
      cli: { version: '3.0.61', error: null },
      installationId: 'ec8a5711-873e-4fd5-9bd1-41a21c31e123',
      installationIdError: null,
    }),
};
const CLINE_PLUGIN_CONFIGURED_PROBE = {
  probeClinePlugin: () => Promise.resolve({ configured: true, definitionDigest: 'sha256:cline-plugin-definition', error: null }),
};
const OPENCLAW_DETECTED_PROBE = {
  probeOpenClaw: () =>
    Promise.resolve({
      cli: { version: process.platform === 'win32' ? '2026.11.8' : '2026.9.9', error: null },
      installationId: '9226117c-caa4-4ad5-997e-9d8ba8e5e1c8',
      installationIdError: null,
    }),
};
const OPENCLAW_PLUGIN_CONFIGURED_PROBE = {
  probeOpenClawPlugin: () => Promise.resolve({ configured: true, definitionDigest: 'sha256:openclaw-plugin-definition', error: null }),
};

const CROSS_AGENT_IDENTITIES = [
  {
    agentType: 'claude-code',
    surfaceId: 'tui',
    connectorInstallationId: 'claude-cross-agent-installation',
    nativeSessionId: 'claude-cross-agent-session',
  },
  {
    agentType: 'opencode',
    surfaceId: 'tui',
    connectorInstallationId: '773aaac8-f51e-4c35-ae65-70bc7dfae95a',
    nativeSessionId: 'opencode-cross-agent-session',
  },
] as const;

async function bindScopedAgent(core: RunningCore, credentials: InMemorySecureCredentialStore, identity: (typeof CROSS_AGENT_IDENTITIES)[number]) {
  expect(() => requireAgentProvider(core.stack.agentGateway.listAgents(), identity.agentType)).not.toThrow();
  const connection = requireAgentProvider(core.stack.agentGateway.listAgents(), identity.agentType);
  await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
  const connector = core.stack.agentGateway.connectorFor(identity.agentType);
  if (connector === null) throw new Error(`${identity.agentType} connector was not registered`);
  const bootstrap = await connector.bootstrap({
    ...identity,
    capabilityFingerprint: agentConnectorCapabilityFingerprint(identity),
    lifecycleSource: 'STARTUP',
  });
  if (bootstrap.bindingKeychainAccount === null) {
    throw new Error(`${identity.agentType} binding credential was not created`);
  }
  const bindingSecret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, bootstrap.bindingKeychainAccount);
  if (bindingSecret === null) throw new Error(`${identity.agentType} binding credential is unavailable`);
  const captureGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'NEW_CONVERSATION_CAPTURE',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  const contextGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  return { bindingSecret, captureGrant, connection, connector, contextGrant, identity };
}

describe('root Agent adapter composition', () => {
  it.each(['supported', 'unsupported', 'missing'] as const)(
    'uses Cline minimum version for catalog defaults on supported platforms: %s',
    async (versionCase) => {
      const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-cline-version-policy-'));
      dataDirs.push(dataDir);
      let version: string | null = versionCase === 'supported' ? '3.0.61' : versionCase === 'missing' ? null : '0.0.1';
      const core = await startCore({
        ...ISOLATED_AGENT_PROBES,
        clineProbe: { probeCline: async () => ({ ...(await CLINE_DETECTED_PROBE.probeCline()), cli: { version, error: null } }) },
        clinePluginProbe: CLINE_PLUGIN_CONFIGURED_PROBE,
        dataDir,
        platform: new FakePlatformAdapter(dataDir),
        port: await freePort(),
        autoOpen: false,
      });
      running.push(core);
      expect(() => requireAgentProvider(core.stack.agentGateway.listAgents(), 'cline')).not.toThrow();
      const provider = requireAgentProvider(core.stack.agentGateway.listAgents(), 'cline');
      expect(provider.preference).toBe(versionCase === 'supported' ? 'enabled' : 'disabled');
      if (versionCase !== 'supported') expect(provider.observed.state).toBe(versionCase === 'missing' ? 'WAITING_FOR_AGENT' : 'INCOMPATIBLE');
      core.stack.userControl.setAgentConnectionPreference(provider.agentRegistrationId, versionCase === 'supported' ? 'disabled' : 'enabled');
      version = versionCase === 'supported' ? '0.0.1' : '3.0.61';
      await core.stack.agentGateway.syncCatalog({ initialDeploymentSync: false });
      expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'cline').preference).toBe(versionCase === 'supported' ? 'disabled' : 'enabled');
    },
  );

  it('composes the registered providers on supported platforms', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-current-agent-catalog-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      claudeCodeProbe: CLAUDE_CODE_DETECTED_PROBE,
      claudeCodeHookProbe: CLAUDE_CODE_HOOK_CONFIGURED_PROBE,
      openCodeProbe: OPENCODE_DETECTED_PROBE,
      openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED_PROBE,
      hermesProbe: HERMES_DETECTED_PROBE,
      hermesPluginProbe: HERMES_PLUGIN_CONFIGURED_PROBE,
      clineProbe: CLINE_DETECTED_PROBE,
      clinePluginProbe: CLINE_PLUGIN_CONFIGURED_PROBE,
      openClawProbe: OPENCLAW_DETECTED_PROBE,
      openClawPluginProbe: OPENCLAW_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    expect(core.stack.agentGateway.listAgents().map(({ agentType, provider }) => [agentType, provider !== null])).toEqual([
      ...(process.platform === 'darwin' || process.platform === 'win32' ? [['workbuddy', true]] : []),
      ['claude-code', true],
      ['codex', true],
      ['openclaw', true],
      ['hermes', true],
      ['opencode', true],
      ['cline', true],
    ]);
    expect(
      [
        core.stack.claudeCodeAdapter,
        core.stack.codexAdapter,
        core.stack.openClawAdapter,
        core.stack.hermesAdapter,
        core.stack.openCodeAdapter,
        core.stack.clineAdapter,
      ].map((adapter) => {
        const descriptor = adapter.descriptor();
        return [descriptor.agentType, descriptor.contextRefreshSurface];
      }),
    ).toEqual([
      ['claude-code', 'NONE'],
      ['codex', 'EXPLICIT_MCP_TOOL'],
      ['openclaw', 'NONE'],
      ['hermes', 'NONE'],
      ['opencode', 'NONE'],
      ['cline', 'NONE'],
    ]);
  });

  it('keeps two provider ports scoped through Context revocation and Source deletion', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-cross-agent-root-'));
    dataDirs.push(dataDir);
    const credentials = new InMemorySecureCredentialStore();
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      claudeCodeProbe: CLAUDE_CODE_DETECTED_PROBE,
      claudeCodeHookProbe: CLAUDE_CODE_HOOK_CONFIGURED_PROBE,
      openCodeProbe: OPENCODE_DETECTED_PROBE,
      openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED_PROBE,
      hermesProbe: HERMES_DETECTED_PROBE,
      hermesPluginProbe: HERMES_PLUGIN_CONFIGURED_PROBE,
      clineProbe: CLINE_DETECTED_PROBE,
      clinePluginProbe: CLINE_PLUGIN_CONFIGURED_PROBE,
      openClawProbe: OPENCLAW_DETECTED_PROBE,
      openClawPluginProbe: OPENCLAW_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir, credentials),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const [claude, openCode] = await Promise.all(CROSS_AGENT_IDENTITIES.map((identity) => bindScopedAgent(core, credentials, identity)));
    if (claude === undefined || openCode === undefined) {
      throw new Error('cross-Agent fixtures did not bind both providers');
    }
    const preflight = (
      agent: Awaited<ReturnType<typeof bindScopedAgent>>,
      nativeTurnId: string,
      eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED' = 'USER_PROMPT_SUBMITTED',
    ) => ({
      agentType: agent.identity.agentType,
      surfaceId: agent.identity.surfaceId,
      connectorInstallationId: agent.identity.connectorInstallationId,
      capabilityFingerprint: agentConnectorCapabilityFingerprint(agent.identity),
      nativeSessionId: agent.identity.nativeSessionId,
      eventKind,
      nativeTurnId,
      cwdHint: '/isolated-workspace',
    });

    core.stack.dataLifecycle.revokeGrant(claude.contextGrant.permissionId);
    await expect(claude.connector.exchangePreflight(preflight(claude, 'claude-after-revoke'), claude.bindingSecret)).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: true,
      contextEligible: false,
    });
    await expect(openCode.connector.exchangePreflight(preflight(openCode, 'opencode-after-claude-revoke'), openCode.bindingSecret)).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      contextEligible: true,
    });

    core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: claude.connection.agentRegistrationId }),
    });
    core.stack.dataLifecycle.revokeGrant(openCode.contextGrant.permissionId);
    await expect(claude.connector.exchangePreflight(preflight(claude, 'claude-after-opencode-revoke'), claude.bindingSecret)).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      contextEligible: true,
    });
    await expect(openCode.connector.exchangePreflight(preflight(openCode, 'opencode-after-revoke'), openCode.bindingSecret)).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: true,
      contextEligible: false,
    });

    const capturedTurn = 'claude-delete-isolation-turn';
    await expect(
      claude.connector.exchangeEvent(
        {
          schemaVersion: 2,
          nativeEvent: null,
          ...preflight(claude, capturedTurn),
          role: 'USER',
          finality: null,
          bridgeRequestId: 'claude-delete-isolation-request',
          cursor: null,
          gap: null,
          payload: 'canonical Source owned by Claude Code',
          occurredAtMs: null,
          capturedAtMs: Date.now(),
        },
        claude.bindingSecret,
      ),
    ).resolves.toMatchObject({ outcome: 'ACCEPTED' });
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    const sourceId = core.stack.sourceEvidence.connectorCapture.conversationScope({
      userId: core.stack.userControl.getState().userId,
      agentRegistrationId: claude.connection.agentRegistrationId,
      connectorInstallationId: claude.identity.connectorInstallationId,
      nativeSessionId: claude.identity.nativeSessionId,
      nativeTurnId: capturedTurn,
    }).sourceId;
    if (sourceId === null) throw new Error('Claude Code capture source was not committed');
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(sourceId);
    if (target === null) throw new Error('Claude Code deletion target was not found');
    core.stack.db.transaction(() => {
      const pending = core.stack.sourceEvidence.markSourceDeletePending(sourceId, target.sourceGeneration);
      core.stack.dataLifecycle.beginSourceDeletion(sourceId, pending.sourceGeneration);
    });

    // An accepted USER replay still authorizes an original read. Delete must
    // retire that scope before replay eligibility can reuse its old grant.
    await expect(claude.connector.exchangePreflight(preflight(claude, capturedTurn), claude.bindingSecret)).resolves.toMatchObject({
      outcome: 'STALE_AGENT_SESSION',
      captureEligible: false,
      contextEligible: false,
    });
    await expect(claude.connector.exchangePreflight(preflight(claude, capturedTurn, 'ASSISTANT_STOP_OBSERVED'), claude.bindingSecret)).resolves.toMatchObject({
      outcome: 'STALE_AGENT_SESSION',
    });
    await expect(openCode.connector.exchangePreflight(preflight(openCode, 'opencode-after-claude-delete'), openCode.bindingSecret)).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: true,
      contextEligible: false,
    });
  });

  it('registers Claude Code with the shared binding and session port', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-claude-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      claudeCodeProbe: CLAUDE_CODE_DETECTED_PROBE,
      claudeCodeHookProbe: CLAUDE_CODE_HOOK_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    expect(() => requireAgentProvider(core.stack.agentGateway.listAgents(), 'claude-code')).not.toThrow();
    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'claude-code');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'CLAUDE_CODE_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('claude-code');
    if (connector === null) throw new Error('Claude Code connector was not registered');
    await expect(
      connector.bootstrap({
        agentType: 'claude-code',
        surfaceId: 'tui',
        connectorInstallationId: 'b65d7bf4-a68f-4a55-bc9b-c733a7b9600d',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'claude-code', surfaceId: 'tui' }),
        nativeSessionId: 'claude-native-session-1',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'claude-code')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  if (process.platform === 'win32') {
    it('uses the managed OpenClaw default file probe and public CLI environment through Core', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-managed-openclaw-stack-'));
      dataDirs.push(root);
      const home = join(root, 'home');
      const layout = resolveWindowsInstallLayout({ USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local') }, join(root, 'installation'));
      const paths = managedAgentPaths(layout);
      const dataDir = join(root, 'active-data-generation');
      let installed = false;
      let hooks: Record<string, boolean> | null = null;
      let installationId = '9226117c-caa4-4ad5-997e-9d8ba8e5e1c8';
      const cli = vi.spyOn(processOpenClawCommandRunner, 'run').mockImplementation(async ({ args, environment }) => {
        expect(environment['OPENCLAW_STATE_DIR']).toBe(layout.openClawStateDir);
        expect(environment['OPENCLAW_CONFIG_PATH']).toBe(layout.openClawConfigPath);
        if (args[0] === 'plugins' && args[1] === 'registry')
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              state: 'fresh',
              persisted: {
                installRecords: installed
                  ? {
                      [OPENCLAW_PLUGIN_ID]: { source: 'path', sourcePath: paths.openClawPluginRoot, installPath: paths.openClawPluginRoot },
                    }
                  : {},
              },
            }),
          };
        if (args[0] === 'plugins' && args[1] === 'inspect')
          return installed
            ? {
                exitCode: 0,
                stdout: JSON.stringify({
                  plugin: { id: OPENCLAW_PLUGIN_ID, rootDir: paths.openClawPluginRoot, enabled: true },
                  install: { installPath: paths.openClawPluginRoot },
                }),
                stderr: '',
              }
            : { exitCode: 1, stdout: '', stderr: 'Plugin not found: sapilume-openclaw' };
        if (args[0] === 'plugins' && args[1] === 'install') {
          expect(args).toContain(paths.openClawPluginRoot);
          installed = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'config' && args[1] === 'set') {
          hooks ??= {};
          hooks[args[2]!.split('.').at(-1)!] = JSON.parse(args[3]!) as boolean;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'config' && args[1] === 'get') {
          if (!installed && hooks === null) return { exitCode: 1, stdout: '', stderr: 'Config path not found' };
          return {
            exitCode: 0,
            stdout: JSON.stringify(
              args[2] === 'plugins'
                ? {
                    load: { paths: installed ? [paths.openClawPluginRoot] : [] },
                    entries: { [OPENCLAW_PLUGIN_ID]: { enabled: installed, ...(hooks === null ? {} : { hooks }) } },
                  }
                : hooks,
            ),
            stderr: '',
          };
        }
        throw new Error('unexpected isolated OpenClaw command');
      });
      let core: RunningCore | null = null;
      const failures: unknown[] = [];
      try {
        core = await startCore({
          ...ISOLATED_AGENT_PROBES,
          managedInstallLayout: layout,
          openClawPluginProbe: undefined,
          openClawProbe: { probeOpenClaw: async () => ({ ...(await OPENCLAW_DETECTED_PROBE.probeOpenClaw()), installationId }) },
          dataDir,
          platform: new FakePlatformAdapter(dataDir),
          port: await freePort(),
          autoOpen: false,
        });
        const installation = core.stack.installations.get();
        if (installation === null) throw new Error('Core installation identity missing');
        installationId = installation.installationId;
        const context = { installationId };
        const registry = createProductionLifecycleExternalEffects({
          layout,
          codexRunner: {
            run: async () => {
              throw new Error('unexpected Codex CLI');
            },
          },
          cliTimeoutMs: 1_000,
        });
        await registry.applySubset(
          await registry.planSubset(['openclaw-plugin-root', 'openclaw-plugin-registration', 'openclaw-installation-identity'], context),
          context,
        );
        expect(installed).toBe(true);
        expect(hooks).toEqual({ allowConversationAccess: true, allowPromptInjection: true });
        await core.stack.agentGateway.syncCatalog({ initialDeploymentSync: false });
        expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'openclaw').observed).toMatchObject({
          state: 'CONNECTING',
          reason: { code: 'OPENCLAW_REBIND_REQUIRED' },
        });
        const connector = core.stack.agentGateway.connectorFor('openclaw');
        if (connector === null) throw new Error('OpenClaw connector missing');
        expect(
          await connector.bootstrap({
            agentType: 'openclaw',
            surfaceId: 'im-gateway',
            connectorInstallationId: installationId,
            capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'openclaw', surfaceId: 'im-gateway' }),
            nativeSessionId: 'managed-openclaw',
            lifecycleSource: 'STARTUP',
          }),
        ).toMatchObject({ outcome: 'CONNECTED' });
      } catch (error) {
        failures.push(error);
      }
      try {
        await core?.close();
      } catch (error) {
        failures.push(error);
      }
      cli.mockRestore();
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'managed OpenClaw composition and cleanup failed');
    });

    it('uses the managed Hermes default file probe and CLI home through Core composition', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-managed-hermes-stack-'));
      dataDirs.push(root);
      const home = join(root, 'home');
      const layout = resolveWindowsInstallLayout(
        { USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local'), HERMES_HOME: join(home, 'hermes-isolated') },
        join(root, 'installation'),
      );
      const dataDir = join(root, 'active-data-generation');
      let enabled = false;
      let installationId = '562c2dc7-d707-44f2-9d5c-2609508cd2f4';
      const commands: string[] = [];
      const cli = vi.spyOn(ProcessHermesCliRunner.prototype, 'run').mockImplementation(async (input) => {
        expect(input.hermesHome).toBe(layout.hermesHome);
        commands.push(input.args.join(' '));
        if (input.args[1] === 'list')
          return {
            output: JSON.stringify(enabled ? [{ name: 'sapilume', status: 'enabled', version: '1.0.0', description: 'Sapilume', source: 'user' }] : []),
            error: null,
          };
        if (input.args[1] === 'enable') enabled = true;
        else if (input.args[1] === 'disable') enabled = false;
        else throw new Error('unexpected isolated Hermes command');
        return { output: 'ok', error: null };
      });
      let core: RunningCore | null = null;
      const failures: unknown[] = [];
      try {
        core = await startCore({
          ...ISOLATED_AGENT_PROBES,
          managedInstallLayout: layout,
          hermesPluginProbe: undefined,
          hermesProbe: { probeHermes: async () => ({ ...(await HERMES_DETECTED_PROBE.probeHermes()), installationId }) },
          dataDir,
          platform: new FakePlatformAdapter(dataDir),
          port: await freePort(),
          autoOpen: false,
        });
        const installation = core.stack.installations.get();
        if (installation === null) throw new Error('Core installation identity missing');
        installationId = installation.installationId;
        const context = { installationId };
        const registry = createProductionLifecycleExternalEffects({
          layout,
          codexRunner: {
            run: async () => {
              throw new Error('unexpected Codex CLI');
            },
          },
          cliTimeoutMs: 1_000,
        });
        await registry.applySubset(await registry.planSubset(['hermes-plugin', 'hermes-installation-identity'], context), context);
        const beforeRefresh = commands.length;
        await core.stack.agentGateway.syncCatalog({ initialDeploymentSync: false });
        expect(commands.slice(beforeRefresh)).toEqual(['plugins list --enabled --user --json']);
        expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'hermes').observed).toMatchObject({
          state: 'CONNECTING',
          reason: { code: 'HERMES_REBIND_REQUIRED' },
        });
        const connector = core.stack.agentGateway.connectorFor('hermes');
        if (connector === null) throw new Error('Hermes connector missing');
        expect(
          await connector.bootstrap({
            agentType: 'hermes',
            surfaceId: 'tui',
            connectorInstallationId: installationId,
            capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'hermes', surfaceId: 'tui' }),
            nativeSessionId: 'managed-hermes',
            lifecycleSource: 'STARTUP',
          }),
        ).toMatchObject({ outcome: 'CONNECTED' });
      } catch (error) {
        failures.push(error);
      }
      try {
        await core?.close();
      } catch (error) {
        failures.push(error);
      }
      cli.mockRestore();
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'managed Hermes composition and cleanup failed');
    });

    it('uses the managed layout through the default Codex, Claude, OpenCode and Cline adapter stack', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-managed-default-stack-'));
      dataDirs.push(root);
      const home = join(root, 'home');
      const layout = {
        ...resolveWindowsInstallLayout(
          { USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local'), CLINE_HOME: join(home, '.cline') },
          join(root, 'installation'),
        ),
        templatesDir: join(root, 'unavailable-source-templates'),
      };
      const dataDir = join(root, 'active-data-generation');
      let installationId = '773aaac8-f51e-4c35-ae65-70bc7dfae95a';
      const paths = managedAgentPaths(layout);
      cpSync(codexPluginTemplatesDir, paths.assets['codex-marketplace'], { recursive: true });
      const core = await startCore({
        ...ISOLATED_AGENT_PROBES,
        managedInstallLayout: layout,
        codexProbe: {
          probeCodex: async () => ({
            cli: { version: '0.147.0', error: null },
            desktop: { version: null, error: null },
            ideExtensionDetected: false,
            ideExtensionError: null,
            codexInstallationId: installationId,
            codexInstallationIdError: null,
          }),
        },
        codexPluginProbe: undefined,
        claudeCodeProbe: { probeClaudeCode: async () => ({ ...(await CLAUDE_CODE_DETECTED_PROBE.probeClaudeCode()), installationId }) },
        openCodeProbe: { probeOpenCode: async () => ({ ...(await OPENCODE_DETECTED_PROBE.probeOpenCode()), installationId }) },
        clineProbe: { probeCline: async () => ({ ...(await CLINE_DETECTED_PROBE.probeCline()), installationId }) },
        claudeCodeHookProbe: undefined,
        openCodePluginProbe: undefined,
        clinePluginProbe: undefined,
        dataDir,
        platform: new FakePlatformAdapter(dataDir),
        port: await freePort(),
        autoOpen: false,
      });
      running.push(core);
      const installation = core.stack.installations.get();
      if (installation === null) throw new Error('Core installation identity missing');
      installationId = installation.installationId;
      const context = { installationId };
      let marketplace: string | null = null;
      let pluginEnabled = false;
      const registry = createProductionLifecycleExternalEffects({
        layout,
        codexRunner: {
          async run(args, codexHome) {
            expect(codexHome).toBe(layout.codexHome);
            if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'add') marketplace = args[3]!;
            else if (args.join(' ') === 'plugin add sapilume@sapilume-local') {
              if (marketplace === null) throw new Error('isolated marketplace missing');
              const source = join(marketplace, 'plugins', 'sapilume');
              const manifest = JSON.parse(readFileSync(join(source, '.codex-plugin', 'plugin.json'), 'utf8')) as { version: string };
              cpSync(source, join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume', manifest.version), { recursive: true });
              pluginEnabled = true;
            } else throw new Error('unexpected isolated Codex command');
            mkdirSync(codexHome, { recursive: true });
            writeFileSync(
              join(codexHome, 'config.toml'),
              `[marketplaces.sapilume-local]\nsource_type = "local"\nsource = ${JSON.stringify(marketplace)}\n` +
                (pluginEnabled ? '\n[plugins."sapilume@sapilume-local"]\nenabled = true\n' : ''),
            );
            return '';
          },
        },
        cliTimeoutMs: 1_000,
      });
      const planned = await registry.planSubset(
        [
          'codex-marketplace',
          'codex-plugin',
          'claude-code-hooks',
          'claude-code-installation-identity',
          'opencode-plugin',
          'opencode-installation-identity',
          'cline-plugin',
          'cline-session-shutdown-hook',
          'cline-installation-identity',
        ],
        context,
      );
      await registry.applySubset(planned, context);
      await core.stack.agentGateway.syncCatalog({ initialDeploymentSync: false });
      for (const agentType of ['codex', 'claude-code', 'opencode', 'cline'] as const) {
        expect(() => requireAgentProvider(core.stack.agentGateway.listAgents(), agentType)).not.toThrow();
        const provider = requireAgentProvider(core.stack.agentGateway.listAgents(), agentType);
        expect(provider.observed).toMatchObject({
          state: 'CONNECTING',
          reason: { code: agentType === 'codex' ? 'CODEX_HOOK_TRUST_REQUIRED' : expect.stringContaining('REBIND_REQUIRED') },
        });
        const connector = core.stack.agentGateway.connectorFor(agentType);
        if (connector === null) throw new Error('managed connector missing');
        const surfaceId = 'tui';
        expect(
          await connector.bootstrap({
            agentType,
            surfaceId,
            connectorInstallationId: installationId,
            capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType, surfaceId }),
            nativeSessionId: `managed-${agentType}`,
            lifecycleSource: 'STARTUP',
          }),
        ).toMatchObject({ outcome: 'CONNECTED' });
      }
    });

    it.each(['supported', 'unsupported', 'missing'] as const)('uses native Agent version policies for Windows catalog defaults: %s', async (versionCase) => {
      const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-agent-version-policy-'));
      dataDirs.push(dataDir);
      let currentCase: string = versionCase;
      const version = (supported: string) => (currentCase === 'supported' ? supported : currentCase === 'missing' ? null : '0.0.1');
      const core = await startCore({
        ...ISOLATED_AGENT_PROBES,
        clineProbe: { probeCline: async () => ({ ...(await CLINE_DETECTED_PROBE.probeCline()), cli: { version: version('3.0.61'), error: null } }) },
        clinePluginProbe: CLINE_PLUGIN_CONFIGURED_PROBE,
        hermesProbe: { probeHermes: async () => ({ ...(await HERMES_DETECTED_PROBE.probeHermes()), cli: { version: version('0.22.0'), error: null } }) },
        hermesPluginProbe: HERMES_PLUGIN_CONFIGURED_PROBE,
        openCodeProbe: {
          probeOpenCode: async () => ({ ...(await OPENCODE_DETECTED_PROBE.probeOpenCode()), cli: { version: version('1.18.18'), error: null } }),
        },
        openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED_PROBE,
        openClawProbe: {
          probeOpenClaw: async () => ({ ...(await OPENCLAW_DETECTED_PROBE.probeOpenClaw()), cli: { version: version('2026.11.8'), error: null } }),
        },
        openClawPluginProbe: OPENCLAW_PLUGIN_CONFIGURED_PROBE,
        dataDir,
        platform: new FakePlatformAdapter(dataDir),
        port: await freePort(),
        autoOpen: false,
      });
      running.push(core);
      const agentTypes = ['cline', 'hermes', 'opencode', 'openclaw'] as const;
      for (const agentType of agentTypes) {
        expect(() => requireAgentProvider(core.stack.agentGateway.listAgents(), agentType)).not.toThrow();
        const provider = requireAgentProvider(core.stack.agentGateway.listAgents(), agentType);
        expect(provider.preference).toBe(versionCase === 'supported' ? 'enabled' : 'disabled');
        if (versionCase !== 'supported') expect(provider.observed.state).toBe(versionCase === 'missing' ? 'WAITING_FOR_AGENT' : 'INCOMPATIBLE');
        core.stack.userControl.setAgentConnectionPreference(provider.agentRegistrationId, versionCase === 'supported' ? 'disabled' : 'enabled');
      }
      currentCase = versionCase === 'supported' ? 'unsupported' : 'supported';
      await core.stack.agentGateway.syncCatalog({ initialDeploymentSync: false });
      for (const agentType of agentTypes) {
        expect(requireAgentProvider(core.stack.agentGateway.listAgents(), agentType).preference).toBe(versionCase === 'supported' ? 'disabled' : 'enabled');
      }
    });

    it.each(['installation', 'digest', 'disabled'] as const)(
      'rejects OpenCode bootstrap when catalog changes during credential creation: %s',
      async (change) => {
        const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-opencode-catalog-race-'));
        dataDirs.push(dataDir);
        let installationId = '773aaac8-f51e-4c35-ae65-70bc7dfae95a';
        let definitionDigest = 'sha256:opencode-plugin-definition';
        const credentials = new InMemorySecureCredentialStore();
        const core = await startCore({
          ...ISOLATED_AGENT_PROBES,
          openCodeProbe: { probeOpenCode: async () => ({ ...(await OPENCODE_DETECTED_PROBE.probeOpenCode()), installationId }) },
          openCodePluginProbe: { probeOpenCodePlugin: async () => ({ configured: true, definitionDigest, error: null }) },
          dataDir,
          platform: new FakePlatformAdapter(dataDir, credentials),
          port: await freePort(),
          autoOpen: false,
        });
        running.push(core);
        expect(() => requireAgentProvider(core.stack.agentGateway.listAgents(), 'opencode')).not.toThrow();
        const registration = requireAgentProvider(core.stack.agentGateway.listAgents(), 'opencode');
        const connector = core.stack.agentGateway.connectorFor('opencode');
        if (connector === null) throw new Error('OpenCode connector was not registered');
        let release!: () => void;
        const permit = new Promise<void>((resolve) => {
          release = resolve;
        });
        let createdAccount: string | null = null;
        const originalCreate = credentials.create.bind(credentials);
        const spy = vi.spyOn(credentials, 'create').mockImplementationOnce(async (service, account, secret) => {
          await originalCreate(service, account, secret);
          createdAccount = account;
          await permit;
        });
        const request = {
          agentType: 'opencode',
          surfaceId: 'tui',
          connectorInstallationId: installationId,
          capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'opencode', surfaceId: 'tui' }),
          nativeSessionId: 'catalog-race',
          lifecycleSource: 'STARTUP' as const,
        };
        const pending = connector.bootstrap(request);
        try {
          const deadline = Date.now() + 5_000;
          while (createdAccount === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
          expect(createdAccount).not.toBeNull();
          if (change === 'installation') installationId = '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90';
          if (change === 'digest') definitionDigest = 'sha256:changed-plugin';
          if (change === 'disabled') core.stack.userControl.setAgentConnectionPreference(registration.agentRegistrationId, 'disabled');
          await core.stack.agentGateway.syncCatalog({ initialDeploymentSync: false });
          release();
          expect(await pending).toMatchObject({
            outcome: change === 'disabled' ? 'AGENT_DISABLED' : 'REBIND_REQUIRED',
            bindingKeychainAccount: null,
            sessionGeneration: null,
          });
          expect(core.stack.userControl.getActiveLocalAgentBinding(registration.agentRegistrationId)).toBeNull();
          expect((await connector.status()).sessionGeneration).toBeNull();
          expect(await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, createdAccount!)).toBeNull();
          core.stack.userControl.setAgentConnectionPreference(registration.agentRegistrationId, 'enabled');
          expect(await connector.bootstrap({ ...request, connectorInstallationId: installationId })).toMatchObject({ outcome: 'CONNECTED' });
        } finally {
          release();
          await pending.finally(() => spy.mockRestore());
        }
      },
    );
  }

  it("registers OpenCode's public plugin surface with the same binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-opencode-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      openCodeProbe: OPENCODE_DETECTED_PROBE,
      openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    expect(() => requireAgentProvider(core.stack.agentGateway.listAgents(), 'opencode')).not.toThrow();
    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'opencode');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'OPENCODE_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('opencode');
    if (connector === null) throw new Error('OpenCode connector was not registered');
    await expect(
      connector.bootstrap({
        agentType: 'opencode',
        surfaceId: 'tui',
        connectorInstallationId: '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'opencode', surfaceId: 'tui' }),
        nativeSessionId: 'opencode-native-session-drift',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'REBIND_REQUIRED', reasonCode: 'BINDING_CONFLICT', bindingKeychainAccount: null, sessionGeneration: null });
    expect(core.stack.userControl.getActiveLocalAgentBinding(initial.agentRegistrationId)).toBeNull();
    await expect(
      connector.bootstrap({
        agentType: 'opencode',
        surfaceId: 'tui',
        connectorInstallationId: '773aaac8-f51e-4c35-ae65-70bc7dfae95a',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'opencode', surfaceId: 'tui' }),
        nativeSessionId: 'opencode-native-session-1',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'opencode')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  it("registers Hermes' public native plugin surface with the shared binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-hermes-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      hermesProbe: HERMES_DETECTED_PROBE,
      hermesPluginProbe: HERMES_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    expect(() => requireAgentProvider(core.stack.agentGateway.listAgents(), 'hermes')).not.toThrow();
    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'hermes');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'HERMES_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('hermes');
    if (connector === null) throw new Error('Hermes connector was not registered');
    await expect(
      connector.bootstrap({
        agentType: 'hermes',
        surfaceId: 'tui',
        connectorInstallationId: '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'hermes', surfaceId: 'tui' }),
        nativeSessionId: 'hermes-native-session-drift',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'REBIND_REQUIRED', reasonCode: 'BINDING_CONFLICT', bindingKeychainAccount: null, sessionGeneration: null });
    expect(core.stack.userControl.getActiveLocalAgentBinding(initial.agentRegistrationId)).toBeNull();
    await expect(
      connector.bootstrap({
        agentType: 'hermes',
        surfaceId: 'tui',
        connectorInstallationId: '562c2dc7-d707-44f2-9d5c-2609508cd2f4',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'hermes', surfaceId: 'tui' }),
        nativeSessionId: 'hermes-native-session-1',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'hermes')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  it("registers Cline's public plugin/session surface with the shared binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-cline-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      clineProbe: CLINE_DETECTED_PROBE,
      clinePluginProbe: CLINE_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    expect(() => requireAgentProvider(core.stack.agentGateway.listAgents(), 'cline')).not.toThrow();
    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'cline');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'CLINE_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('cline');
    if (connector === null) throw new Error('Cline connector was not registered');
    await expect(
      connector.bootstrap({
        agentType: 'cline',
        surfaceId: 'tui',
        connectorInstallationId: '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'cline', surfaceId: 'tui' }),
        nativeSessionId: 'cline-native-session-drift',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'REBIND_REQUIRED', reasonCode: 'BINDING_CONFLICT', bindingKeychainAccount: null, sessionGeneration: null });
    expect(core.stack.userControl.getActiveLocalAgentBinding(initial.agentRegistrationId)).toBeNull();
    await expect(
      connector.bootstrap({
        agentType: 'cline',
        surfaceId: 'tui',
        connectorInstallationId: 'ec8a5711-873e-4fd5-9bd1-41a21c31e123',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'cline', surfaceId: 'tui' }),
        nativeSessionId: 'cline-native-session-1',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'cline')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  it("registers OpenClaw's public IM/Gateway plugin surface with the shared binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      openClawProbe: OPENCLAW_DETECTED_PROBE,
      openClawPluginProbe: OPENCLAW_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    expect(() => requireAgentProvider(core.stack.agentGateway.listAgents(), 'openclaw')).not.toThrow();
    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'openclaw');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'OPENCLAW_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('openclaw');
    if (connector === null) throw new Error('OpenClaw connector was not registered');
    await expect(
      connector.bootstrap({
        agentType: 'openclaw',
        surfaceId: 'im-gateway',
        connectorInstallationId: '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'openclaw', surfaceId: 'im-gateway' }),
        nativeSessionId: 'openclaw-native-session-drift',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'REBIND_REQUIRED', reasonCode: 'BINDING_CONFLICT', bindingKeychainAccount: null, sessionGeneration: null });
    expect(core.stack.userControl.getActiveLocalAgentBinding(initial.agentRegistrationId)).toBeNull();
    await expect(
      connector.bootstrap({
        agentType: 'openclaw',
        surfaceId: 'im-gateway',
        connectorInstallationId: '9226117c-caa4-4ad5-997e-9d8ba8e5e1c8',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'openclaw', surfaceId: 'im-gateway' }),
        nativeSessionId: 'agent:main:channel',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'openclaw')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });
});

it('does not inherit old Source exact capture or Context grants across a real Core head advance', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-source-exact-core-'));
  dataDirs.push(dataDir);
  const credentials = new InMemorySecureCredentialStore();
  const core = await startCore({
    ...ISOLATED_AGENT_PROBES,
    claudeCodeProbe: CLAUDE_CODE_DETECTED_PROBE,
    claudeCodeHookProbe: CLAUDE_CODE_HOOK_CONFIGURED_PROBE,
    dataDir,
    platform: new FakePlatformAdapter(dataDir, credentials),
    port: await freePort(),
    autoOpen: false,
  });
  running.push(core);
  // Freeze only this isolated fixture's scheduler. Foreground runDueNow remains
  // the original production runner; no race decides whether revoke precedes drain.
  await core.stack.stopBackgroundWork();
  const agent = await bindScopedAgent(core, credentials, CROSS_AGENT_IDENTITIES[0]);
  const userId = core.stack.userControl.getState().userId;
  const registration = agent.connection.agentRegistrationId;
  const preflight = (nativeTurnId: string) => ({
    ...agent.identity,
    capabilityFingerprint: agentConnectorCapabilityFingerprint(agent.identity),
    eventKind: 'USER_PROMPT_SUBMITTED' as const,
    nativeTurnId,
    cwdHint: '/isolated-workspace',
  });
  const inspect = (nativeTurnId: string) => agent.connector.exchangePreflight(preflight(nativeTurnId), agent.bindingSecret);
  const event = (nativeTurnId: string, assistant = false) =>
    agent.connector.exchangeEvent(
      {
        schemaVersion: 2,
        nativeEvent: null,
        ...preflight(nativeTurnId),
        eventKind: assistant ? 'ASSISTANT_STOP_OBSERVED' : 'USER_PROMPT_SUBMITTED',
        role: assistant ? 'ASSISTANT' : 'USER',
        finality: assistant ? 'TERMINAL' : null,
        bridgeRequestId: `${nativeTurnId}:${assistant}`,
        cursor: null,
        gap: null,
        payload: `synthetic exact-source:${nativeTurnId}:${assistant}`,
        occurredAtMs: null,
        capturedAtMs: Date.now(),
      },
      agent.bindingSecret,
    );
  const accept = async (nativeTurnId: string, assistant = false) => {
    const result = await event(nativeTurnId, assistant);
    expect(result.outcome).toBe('ACCEPTED');
    if (result.inboxId === null) throw new Error('accepted fixture inbox missing');
    const row = core.stack.sourceEvidence.connectorCapture.inbox(result.inboxId);
    if (row === null) throw new Error('accepted fixture owner row missing');
    return row;
  };
  const drain = async (...inboxIds: string[]) => {
    for (let pass = 0; pass < 4; pass++) {
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
      if (inboxIds.every((id) => core.stack.sourceEvidence.connectorCapture.inbox(id)?.status === 'committed')) break;
    }
    for (const id of inboxIds) expect(core.stack.sourceEvidence.connectorCapture.inbox(id)?.status).toBe('committed');
  };
  const scope = (nativeTurnId: string) =>
    core.stack.sourceEvidence.connectorCapture.conversationScope({
      userId,
      agentRegistrationId: registration,
      connectorInstallationId: agent.identity.connectorInstallationId,
      nativeSessionId: agent.identity.nativeSessionId,
      nativeTurnId,
    });

  const first = await accept('exact-source-first');
  await drain(first.inboxId);
  const source0 = first.captureSourceId;
  // bindScopedAgent granted both agent-wide ranges; remove both so neither can
  // hide an incorrect Source EXACT match.
  core.stack.dataLifecycle.revokeGrant(agent.captureGrant.permissionId);
  core.stack.dataLifecycle.revokeGrant(agent.contextGrant.permissionId);
  const exact0 = (['NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY'] as const).map((useKind) =>
    core.stack.dataLifecycle.grantUse({ useKind, userId, scope: exactDataUseScope({ agent: registration, source: source0 }) }),
  );
  await expect(inspect('unaccepted-old-source-control')).resolves.toMatchObject({
    outcome: 'ELIGIBLE',
    captureEligible: true,
    contextEligible: true,
  });

  const target = core.stack.sourceEvidence.findSourceDeletionTarget(source0);
  if (target === null) throw new Error('real Source deletion target missing');
  core.stack.sourceDeletionCommands.request({ sourceId: source0, expectedSourceGeneration: target.sourceGeneration });
  expect(scope('unaccepted-empty-head')).toEqual({ sourceId: null, conversationCaptureGeneration: 1, available: true });
  await expect(inspect('unaccepted-empty-head')).resolves.toMatchObject({
    outcome: 'DATA_USE_DENIED',
    captureEligible: false,
    contextEligible: false,
  });
  await expect(event('unaccepted-empty-head')).resolves.toMatchObject({ outcome: 'DATA_USE_DENIED', inboxId: null });
  for (const grant of exact0) expect(core.stack.dataLifecycle.dataUseGrant(grant.permissionId)?.state).toBe('granted');

  // A new Source cannot be created with a grant for the deleted Source. One
  // explicit temporary agent-wide CAPTURE grant is the legitimate bootstrap.
  const temporary = core.stack.dataLifecycle.grantUse({
    useKind: 'NEW_CONVERSATION_CAPTURE',
    userId,
    scope: exactDataUseScope({ agent: registration }),
  });
  const next = await accept('new-source-accepted-before-revoke');
  const source1 = next.captureSourceId;
  expect(source1).not.toBe(source0);
  expect(scope('unaccepted-new-head')).toEqual({ sourceId: source1, conversationCaptureGeneration: 1, available: true });
  expect(
    core.stack.db.get(
      `SELECT initial_context_eligible, conversation_capture_generation
    FROM ar_run_coordination_records WHERE native_turn_id=?`,
      'new-source-accepted-before-revoke',
    ),
  ).toEqual({ initial_context_eligible: 0, conversation_capture_generation: 1 });
  core.stack.dataLifecycle.revokeGrant(temporary.permissionId);
  expect(core.stack.sourceEvidence.connectorCapture.inbox(next.inboxId)?.status).toBe('accepted');

  // Already accepted USER/assistant family retains its accepted permission;
  // this is not new-Source grant inheritance. A deleted Source would not drain.
  const assistant = await accept('new-source-accepted-before-revoke', true);
  expect(assistant.captureSourceId).toBe(source1);
  expect(assistant.permissionGeneration).toBe(next.permissionGeneration);
  await drain(next.inboxId, assistant.inboxId);

  const beforeDenied = core.stack.db.get('SELECT count(*) AS n FROM se_connector_inbox');
  await expect(inspect('never-accepted-new-head')).resolves.toMatchObject({
    outcome: 'DATA_USE_DENIED',
    captureEligible: false,
    contextEligible: false,
  });
  await expect(event('never-accepted-new-head')).resolves.toMatchObject({ outcome: 'DATA_USE_DENIED', inboxId: null });
  expect(core.stack.db.get('SELECT count(*) AS n FROM se_connector_inbox')).toEqual(beforeDenied);
  for (const grant of exact0) expect(core.stack.dataLifecycle.dataUseGrant(grant.permissionId)?.state).toBe('granted');

  for (const useKind of ['NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY'] as const)
    core.stack.dataLifecycle.grantUse({ useKind, userId, scope: exactDataUseScope({ agent: registration, source: source1 }) });
  await expect(inspect('fresh-source-specific-success')).resolves.toMatchObject({
    outcome: 'ELIGIBLE',
    captureEligible: true,
    contextEligible: true,
  });
  const success = await accept('fresh-source-specific-success');
  expect(success.captureSourceId).toBe(source1);
  // This assertion executes the real Core composition callback as well as
  // ingress; no test eligibilitySnapshot implementation is involved.
  expect(
    core.stack.db.get(
      `SELECT initial_context_eligible, conversation_capture_generation
    FROM ar_run_coordination_records WHERE native_turn_id=?`,
      'fresh-source-specific-success',
    ),
  ).toEqual({ initial_context_eligible: 1, conversation_capture_generation: 1 });
  await drain(success.inboxId);
  expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
});
