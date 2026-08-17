import { runHookMain } from '../../apps/codex-connector/dist/hook-main.js';
import { runMcpMain } from '../../apps/codex-connector/dist/mcp-main.js';
import { brokerCredentialReader } from './credential-broker-client.mjs';

const mode = process.argv[2];
const dataDir = process.argv[3];
const credentialSocketPath = process.argv[4];
const codexHome = process.argv[5];

if (
  mode === undefined ||
  dataDir === undefined ||
  credentialSocketPath === undefined ||
  codexHome === undefined
) {
  throw new Error('connector bridge worker requires mode, data-dir, credential socket and Codex home');
}

const credentialReader = brokerCredentialReader(credentialSocketPath);

if (mode === 'hook') {
  const bridgeRequestId = process.argv[6];
  if (bridgeRequestId === undefined) throw new Error('Hook bridge requires a bridge request id');
  await runHookMain({
    dataDir,
    codexHome,
    coreServiceDefinitionPath: undefined,
    credentialReader,
    bridgeRequestId,
  });
} else if (mode === 'mcp') {
  await runMcpMain({ dataDir, codexHome, credentialReader, cwd: process.cwd() });
} else {
  throw new Error(`unknown connector bridge mode: ${mode}`);
}
