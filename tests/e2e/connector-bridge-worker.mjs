import { runHookMain } from '../../apps/codex-connector/dist/hook-main.js';
import { runMcpMain } from '../../apps/codex-connector/dist/mcp-main.js';
import { brokerCredentialReader } from './credential-broker-client.mjs';
import { join } from 'node:path';

const mode = process.argv[2];
const runtimeRoot = process.argv[3];
const credentialSocketPath = process.argv[4];
const codexHome = process.argv[5];

if (
  mode === undefined ||
  runtimeRoot === undefined ||
  credentialSocketPath === undefined ||
  codexHome === undefined
) {
  throw new Error('connector bridge worker requires mode, runtime root, credential socket and Codex home');
}

const credentialReader = brokerCredentialReader(credentialSocketPath);

if (mode === 'hook') {
  const bridgeRequestId = process.argv[6];
  if (bridgeRequestId === undefined) throw new Error('Hook bridge requires a bridge request id');
  await runHookMain({
    dataDir: runtimeRoot,
    codexHome,
    coreServiceDefinitionPath: join(runtimeRoot, 'e2e-no-native-core-service'),
    credentialReader,
    bridgeRequestId,
  });
} else if (mode === 'mcp') {
  await runMcpMain({ dataDir: runtimeRoot, codexHome, credentialReader, cwd: process.cwd() });
} else {
  throw new Error(`unknown connector bridge mode: ${mode}`);
}
