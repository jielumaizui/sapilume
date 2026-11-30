import { closeSync, fstatSync, readSync } from 'node:fs';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { MAXIMUM_POLICY_BYTES, PackageTrustRejected } from './package-trust-policy.js';

const trustAnchor = '/Library/Sapilume/Trust/package-trust-policy.scj1';

/** The approved macOS bootstrap provisions this system path independently of the upgrade package. */
export function readMacosPackageTrustPolicy(): string {
  if (process.platform !== 'darwin') throw new PackageTrustRejected('the formal package trust source is unavailable on this platform');
  let fd: number;
  try {
    fd = secureNativeFiles.openMacosProtectedFile(trustAnchor);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new PackageTrustRejected('the independent macOS trust anchor is not installed');
    throw error;
  }
  try {
    const before = fstatSync(fd, { bigint: true });
    if (before.size < 1n || before.size > BigInt(MAXIMUM_POLICY_BYTES)) throw new PackageTrustRejected('the macOS trust policy size is invalid');
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) throw new PackageTrustRejected('the macOS trust policy was truncated');
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new PackageTrustRejected('the macOS trust policy changed during verification');
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}
