import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE,
  agentConnectorCapabilityFingerprint,
} from '@sapilume/contracts/agent-connector-contract';
import { readConnectorRuntimeDescriptor } from '@sapilume/agent-connector-bridge/core-client';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { freePort, requireAgentProvider } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { startCore, type RunningCore } from '../../composition/root.js';

const repositoryRoot = join(import.meta.dirname, '../../../../..');
const childPath = join(repositoryRoot, 'apps/codex-connector/test-fixtures/mcp-stdio-child.mjs');
const IDENTITY = {
  agentType: 'codex',
  surfaceId: 'tui',
  connectorInstallationId: 'codex-p3-02-stdio-installation',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
} as const;

const directories: string[] = [];
const running: RunningCore[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of running.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const directory of directories.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Codex stdio Context fixture cleanup failed');
});

describe('Codex explicit Run Context over actual stdio MCP', () => {
  it('runs the bounded refresh denominator through the production Core and Context owner', { timeout: 20_000 }, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-p3-02-stdio-'));
    directories.push(dataDir);
    const codexHome = join(dataDir, 'codex-home');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'installation_id'), `${IDENTITY.connectorInstallationId}\n`);
    const credentials = new InMemorySecureCredentialStore();
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      codexProbe: {
        probeCodex: () =>
          Promise.resolve({
            cli: { version: '0.147.0', error: null },
            desktop: { version: null, error: null },
            ideExtensionDetected: false,
            ideExtensionError: null,
            codexInstallationId: IDENTITY.connectorInstallationId,
            codexInstallationIdError: null,
          }),
      },
      codexPluginProbe: {
        probeCodexPlugin: () =>
          Promise.resolve({
            marketplaceRegistered: true,
            marketplaceSource: '/isolated/marketplace',
            pluginRegistered: true,
            cachePresent: true,
            pluginInstalled: true,
            pluginEnabled: true,
            installedVersion: '0.1.0',
            mcpServerConfigured: true,
            definitionDigest: 'sha256:p3-02-stdio-plugin',
            error: null,
          }),
      },
      dataDir,
      platform: new FakePlatformAdapter(dataDir, credentials),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const connection = requireAgentProvider(core.stack.agentGateway.listAgents(), 'codex');
    await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('codex');
    if (connector === null) throw new Error('Codex connector was not composed');
    const bootstrap = await connector.bootstrap({ ...IDENTITY, nativeSessionId: 'stdio-session', lifecycleSource: 'STARTUP' });
    if (bootstrap.bindingKeychainAccount === null) throw new Error('Codex binding account was not created');
    const bindingSecret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, bootstrap.bindingKeychainAccount);
    if (bindingSecret === null) throw new Error('Codex binding secret was not created');
    const descriptor = readConnectorRuntimeDescriptor(dataDir);
    const bootstrapSecret = await credentials.read(CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE, descriptor.bootstrapCredentialAccount);
    if (bootstrapSecret === null) throw new Error('Core bootstrap secret was not created');
    core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const initial = await connector.deliverContext(
      {
        ...IDENTITY,
        nativeSessionId: 'stdio-session',
        nativeTurnId: 'stdio-turn',
        taskText: 'initial task',
        cwdHint: '/isolated/workspace',
      },
      bindingSecret,
      new AbortController().signal,
    );
    if (initial.runId === null || initial.exposureId === null) throw new Error('initial Run identity was not returned');

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [childPath],
      cwd: repositoryRoot,
      env: {
        ...getDefaultEnvironment(),
        SAPILUME_DATA_DIR: dataDir,
        CODEX_HOME: codexHome,
        SAPILUME_TEST_BINDING_SECRET: bindingSecret,
        SAPILUME_TEST_BOOTSTRAP_SECRET: bootstrapSecret,
      },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'p3-02-stdio-test', version: '0.0.0' });
    try {
      await client.connect(transport);
      const request = (baseExposureId: string, requestId: string, queryText: string) =>
        client.callTool({
          name: 'request_run_context',
          arguments: { runId: initial.runId, baseExposureId, requestId, queryText },
        });
      const first = await request(initial.exposureId, '03d30aa4-2900-4967-bd4f-405c22c277da', 'first supplemental question');
      const firstReplay = await request(initial.exposureId, '03d30aa4-2900-4967-bd4f-405c22c277da', 'first supplemental question');
      expect(first).toMatchObject({
        structuredContent: { outcome: 'UNAVAILABLE', exposureId: expect.any(String), detailCode: 'UNAVAILABLE' },
      });
      const firstExposureId = (first.structuredContent as { exposureId?: unknown }).exposureId;
      expect(firstExposureId).toEqual(expect.any(String));
      expect(firstReplay.structuredContent).toEqual(first.structuredContent);
      const second = await request(firstExposureId as string, 'f3053d7c-0bd9-4c70-a250-ee7503c7e8ad', 'second supplemental question');
      const secondExposureId = (second.structuredContent as { exposureId?: unknown }).exposureId;
      expect(new Set([initial.exposureId, firstExposureId, secondExposureId])).toHaveProperty('size', 3);

      const fourth = await request(secondExposureId as string, 'cc6a6589-5058-48e2-b2f0-a5f385451dfa', 'over budget question');
      expect(fourth.structuredContent).toMatchObject({
        outcome: 'REJECTED',
        runId: null,
        exposureId: null,
        detailCode: 'AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_REACHED',
      });

      const other = await connector.deliverContext(
        {
          ...IDENTITY,
          nativeSessionId: 'stdio-session',
          nativeTurnId: 'stdio-other-turn',
          taskText: 'other task',
          cwdHint: '/isolated/workspace',
        },
        bindingSecret,
        new AbortController().signal,
      );
      if (other.exposureId === null) throw new Error('other Run exposure was not returned');
      const crossRun = await request(other.exposureId, '11dd438e-9ca7-46b3-b57f-6ae814d4e8e5', 'cross-run base');
      expect(crossRun.structuredContent).toMatchObject({ outcome: 'REJECTED', detailCode: 'AGENT_RUNTIME_CONTEXT_BASE_MISMATCH' });

      const inspection = core.stack.agentRuntime.inspectRun(initial.runId);
      expect(inspection?.exposures.map(({ attemptNo, requestKind }) => ({ attemptNo, requestKind }))).toEqual([
        { attemptNo: 1, requestKind: 'INITIAL' },
        { attemptNo: 2, requestKind: 'EXPLICIT_REFRESH' },
        { attemptNo: 3, requestKind: 'EXPLICIT_REFRESH' },
      ]);
      expect(inspection?.exposures[0]?.exposureId).toBe(initial.exposureId);
    } finally {
      await client.close();
    }
  });
});
