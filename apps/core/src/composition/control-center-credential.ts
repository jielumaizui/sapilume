import { randomBytes } from 'node:crypto';
import { CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE } from '@sapilume/contracts/connector-contract';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';

export const CONTROL_CENTER_BOOTSTRAP_SERVICE = 'com.sapilume.control-center.bootstrap';

/**
 * InstallationBootstrapCredential (detailed design §9.2): proves only the
 * same-OS-user installation scope for probe/bootstrap/status/rebind calls. It
 * carries no user content and is neither an agent identity nor a data
 * permission; Binding secrets arrive with F0-05. The service name is a
 * cross-process naming contract owned by @sapilume/contracts.
 */
export const CONNECTOR_BOOTSTRAP_SERVICE = CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE;

export interface EnsuredBootstrapCredential {
  secret: string;
  created: boolean;
}

export async function ensureBootstrapCredential(
  store: SecureCredentialStore,
  service: string,
  installationId: string,
): Promise<EnsuredBootstrapCredential> {
  const existing = await store.read(service, installationId);
  if (existing !== null) {
    if (existing.length < 32) {
      throw new Error('BOOTSTRAP_CREDENTIAL_INVALID');
    }
    return { secret: existing, created: false };
  }

  const secret = randomBytes(32).toString('base64url');
  await store.create(service, installationId, secret);
  return { secret, created: true };
}
