import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

function dataDirectoryDigest(dataDir: string): string {
  if (dataDir.trim().length === 0) {
    throw new Error('Sapilume legacy credential account requires a non-empty data directory');
  }
  return createHash('sha256').update(resolve(dataDir), 'utf8').digest('hex');
}

/** Legacy-v1 account derivation used only by foreground development and baseline adoption. */
export function legacyBootstrapCredentialAccount(dataDir: string): string {
  return `sapilume-v1-${dataDirectoryDigest(dataDir)}`;
}

/** Legacy-v1 Binding account derivation used only while proving the adoption census. */
export function legacyAgentBindingCredentialAccount(dataDir: string, agentType: string): string {
  if (!/^[a-z0-9-]+$/u.test(agentType)) {
    throw new Error('Sapilume legacy binding account requires a canonical Agent type');
  }
  return `${legacyBootstrapCredentialAccount(dataDir)}-agent-${agentType}`;
}
