import { randomBytes } from 'node:crypto';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';

export const CONTROL_CENTER_BOOTSTRAP_SERVICE = 'com.sapilume.control-center.bootstrap';

export interface EnsuredBootstrapCredential {
  secret: string;
  created: boolean;
}

export async function ensureBootstrapCredential(
  store: SecureCredentialStore,
  installationId: string,
): Promise<EnsuredBootstrapCredential> {
  const existing = await store.read(CONTROL_CENTER_BOOTSTRAP_SERVICE, installationId);
  if (existing !== null) {
    if (existing.length < 32) {
      throw new Error('CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_INVALID');
    }
    return { secret: existing, created: false };
  }

  const secret = randomBytes(32).toString('base64url');
  await store.create(CONTROL_CENTER_BOOTSTRAP_SERVICE, installationId, secret);
  return { secret, created: true };
}
