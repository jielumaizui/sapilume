import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const CREDENTIAL_ACCOUNT_VERSION = 1;

function dataDirectoryDigest(dataDir: string): string {
  if (dataDir.trim().length === 0) {
    throw new Error('Sapilume credential account requires a non-empty data directory');
  }
  return createHash('sha256').update(resolve(dataDir), 'utf8').digest('hex');
}

/**
 * Stable, non-secret Keychain account namespace derived from the installation
 * path. Unlike installationId, it remains recoverable after the data
 * directory itself is manually removed.
 */
export function bootstrapCredentialAccount(dataDir: string): string {
  return `sapilume-v${CREDENTIAL_ACCOUNT_VERSION}-${dataDirectoryDigest(dataDir)}`;
}

/** One deterministic Binding account per supported Agent type and data directory. */
export function agentBindingCredentialAccount(dataDir: string, agentType: string): string {
  if (!/^[a-z0-9-]+$/.test(agentType)) {
    throw new Error('Sapilume binding credential account requires a canonical Agent type');
  }
  return `${bootstrapCredentialAccount(dataDir)}-agent-${agentType}`;
}

/**
 * Keychain service name for CognitionModelProfile secrets, written by the
 * core only (F1-02). The database stores the account reference and the
 * secret's SHA-256 fingerprint; the secret itself never leaves the OS
 * credential store.
 */
export function modelProfileCredentialService(role: 'LLM' | 'EMBEDDING' | 'RERANKER'): string {
  return `com.sapilume.cognition-model.${role.toLowerCase()}`;
}

/** Immutable credential version inside one profile namespace. */
export function modelProfileCredentialAccount(
  role: 'LLM' | 'EMBEDDING' | 'RERANKER',
  profileId: string,
  credentialVersionId: string,
): string {
  if (profileId.length === 0 || !/^[a-zA-Z0-9-]+$/.test(credentialVersionId)) {
    throw new Error('Sapilume model credential account requires canonical profile and version ids');
  }
  return `${role.toLowerCase()}-${profileId}-${credentialVersionId}`;
}
