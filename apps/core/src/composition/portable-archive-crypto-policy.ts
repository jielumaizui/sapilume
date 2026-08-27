import { createSecretKey } from 'node:crypto';
import { baselinePortableArchiveCryptoPolicy, type PortableArchiveCryptoPolicy } from './portable-archive-format.js';

export const windowsPortableArchiveCryptoPolicy: PortableArchiveCryptoPolicy = {
  protectBorrowedKey: (key) => createSecretKey(key),
  protectDerivedKey(derived) {
    try {
      return createSecretKey(derived);
    } finally {
      derived.fill(0);
    }
  },
  disposeKey: () => undefined,
};

/** The only platform selection point for in-process archive key representation. */
export function createPortableArchiveCryptoPolicy(platform: NodeJS.Platform = process.platform): PortableArchiveCryptoPolicy {
  return platform === 'win32' ? windowsPortableArchiveCryptoPolicy : baselinePortableArchiveCryptoPolicy;
}
