#!/usr/bin/env node
import { join } from 'node:path';
import { AgentConnectorCoreClient, defaultCredentialReader, withDesktopCoreAvailability } from '@sapilume/agent-connector-bridge/core-client';
import { appendAgentConnectorGapMarker } from '@sapilume/agent-connector-bridge/gap-diagnostics';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import {
  parseWorkBuddyHook,
  WORKBUDDY_INSTALLATION_ID_FILENAME,
  WORKBUDDY_INSTALLATION_ID_PATTERN,
  WorkBuddyProtocolError,
} from '@sapilume/agent-connector-bridge/workbuddy-native';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import { createWorkBuddyMcpServer } from './mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { handleWorkBuddyHook } from './hook.js';

const args = process.argv.slice(2);
function argument(name: string): string {
  const index = args.indexOf(name);
  const value = index < 0 ? undefined : args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new WorkBuddyProtocolError('WORKBUDDY_EXPLICIT_PROFILE_REQUIRED');
  return value;
}

async function main(): Promise<void> {
  const profileRoot = argument('--profile');
  const dataDir = argument('--data-dir');
  const credentialReader = defaultCredentialReader();
  const gap = (code: string) => {
    appendAgentConnectorGapMarker(dataDir, { agentType: 'workbuddy', source: 'workbuddy-hook', eventKind: 'NATIVE', errorCode: code });
  };
  const readInstallationId = () => {
    const id = readUtf8RegularFileNoFollow(join(profileRoot, WORKBUDDY_INSTALLATION_ID_FILENAME), 4096).content.trim();
    if (!WORKBUDDY_INSTALLATION_ID_PATTERN.test(id)) throw new WorkBuddyProtocolError('WORKBUDDY_INSTALLATION_ID_INVALID');
    return id;
  };
  const bindingSecret = async (account: string) => {
    const secret = await credentialReader(AGENT_BINDING_CREDENTIAL_SERVICE, account);
    if (secret === null) throw new WorkBuddyProtocolError('WORKBUDDY_BINDING_SECRET_MISSING');
    return secret;
  };
  const connect = () => AgentConnectorCoreClient.connect({ dataDir, credentialReader });
  if (args.includes('--mcp')) {
    const server = createWorkBuddyMcpServer((operation) =>
      withDesktopCoreAvailability({ dataDir }, async () =>
        operation({
          client: await connect(),
          installationId: readInstallationId(),
          bindingSecret,
        }),
      ),
    );
    await server.connect(new StdioServerTransport());
    return;
  }
  if (!args.includes('--hook')) throw new WorkBuddyProtocolError('WORKBUDDY_MODE_REQUIRED');
  let written = false;
  const writeResponse = async (value: unknown) => {
    await new Promise<void>((resolve, reject) => process.stdout.write(`${JSON.stringify(value)}\n`, (error) => (error ? reject(error) : resolve())));
    written = true;
  };
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 1024 * 1024) throw new WorkBuddyProtocolError('WORKBUDDY_HOOK_TOO_LARGE');
      chunks.push(buffer);
    }
    const hook = parseWorkBuddyHook(Buffer.concat(chunks));
    const installationId = readInstallationId();
    await withDesktopCoreAvailability({ dataDir }, async () =>
      handleWorkBuddyHook(hook, {
        client: await connect(),
        profileRoot,
        installationId,
        writeResponse,
        gap,
        bindingSecret,
      }),
    );
  } catch (error) {
    gap(error instanceof WorkBuddyProtocolError ? error.code : 'WORKBUDDY_BRIDGE_FAILED');
  } finally {
    if (!written) await writeResponse({});
  }
}

main().catch(() => {
  process.stderr.write('sapilume-workbuddy: startup failed\n');
  process.exitCode = 1;
});
