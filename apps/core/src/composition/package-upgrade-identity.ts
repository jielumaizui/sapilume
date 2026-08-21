import { createHash } from 'node:crypto';

/** Deterministic identities make every pre-publication crash artifact derivable from the durable operation id. */
export function packageUpgradeDerivedUuid(operationId: string, role: 'executable' | 'data' | 'pair'): string {
  const bytes = createHash('sha256')
    .update(Buffer.from(`sapilume-package-upgrade/${role}/v1\0${operationId}`, 'utf8'))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function packageUpgradeBindingId(operationId: string): string {
  return createHash('sha256')
    .update(Buffer.from(`sapilume-package-upgrade/binding/v1\0${operationId}`, 'utf8'))
    .digest('hex');
}
