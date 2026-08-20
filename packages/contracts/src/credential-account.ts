import { createHash } from 'node:crypto';

function u32be(value: number): Buffer {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

/** Stable installation identity namespace used by every new E-era credential. */
export function installationCredentialNamespaceV2(installationId: string): string {
  const identity = Buffer.from(installationId, 'utf8');
  if (identity.length < 1 || identity.length > 4096) {
    throw new Error('Sapilume credential namespace requires a bounded installation identity');
  }
  return createHash('sha256')
    .update(Buffer.from('sapilume-credential-account/v2\0', 'ascii'))
    .update(u32be(identity.length))
    .update(identity)
    .digest('base64url');
}

export function installationBootstrapCredentialAccountV2(installationId: string): string {
  return `sapilume-v2-${installationCredentialNamespaceV2(installationId)}`;
}

export function installationAgentBindingCredentialAccountV2(installationId: string, agentType: string): string {
  if (!/^[a-z0-9-]+$/u.test(agentType)) {
    throw new Error('Sapilume binding credential account requires a canonical Agent type');
  }
  return `${installationBootstrapCredentialAccountV2(installationId)}-agent-${agentType}`;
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
