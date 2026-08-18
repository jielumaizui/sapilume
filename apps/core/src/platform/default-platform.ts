import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type PlatformAdapter,
  type SecureCredentialStore,
} from './platform-adapter.js';
import { MacosPlatformAdapter } from './macos-platform.js';
import { WindowsPlatformAdapter } from './windows-platform.js';

export class PlatformCapabilityUnavailable extends Error {
  readonly code = 'PLATFORM_CAPABILITY_UNAVAILABLE';

  constructor(readonly platform: NodeJS.Platform, readonly capability: string) {
    super(`Sapilume ${capability} is unavailable on ${platform}`);
    this.name = 'PlatformCapabilityUnavailable';
  }
}

class UnavailableCredentialStore implements SecureCredentialStore {
  constructor(private readonly platform: NodeJS.Platform) {}

  private unavailable(): Promise<never> {
    return Promise.reject(new PlatformCapabilityUnavailable(this.platform, 'secure credential storage'));
  }

  read(): Promise<string | null> {
    return this.unavailable();
  }

  create(): Promise<void> {
    return this.unavailable();
  }

  delete(): Promise<void> {
    return this.unavailable();
  }
}

/** Fail-closed boundary for hosts without a dedicated native platform owner. */
export class UnsupportedHostPlatformAdapter implements PlatformAdapter {
  readonly kind = 'unsupported-host';
  readonly credentialStoreLabel = 'unavailable secure credential store';
  readonly credentials: SecureCredentialStore;

  constructor(readonly platform: NodeJS.Platform) {
    this.credentials = new UnavailableCredentialStore(platform);
  }

  defaultDataDir(): string {
    return join(homedir(), '.sapilume');
  }

  openBrowser(): Promise<void> {
    return Promise.reject(new PlatformCapabilityUnavailable(this.platform, 'browser opening'));
  }
}

/** The sole production selection point for host platform behavior. */
export function createDefaultPlatformAdapter(
  platform: NodeJS.Platform = process.platform,
): PlatformAdapter {
  if (platform === 'darwin') return new MacosPlatformAdapter();
  if (platform === 'win32') return new WindowsPlatformAdapter(platform);
  return new UnsupportedHostPlatformAdapter(platform);
}
