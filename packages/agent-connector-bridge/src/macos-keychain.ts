import { secureNativeFiles } from './secure-native-files.js';

export interface MacosKeychainNative {
  hasMacosCredential(service: string, account: string, keychainPath: string): boolean;
  readMacosCredential(service: string, account: string, keychainPath: string): string | null;
  createMacosCredential(service: string, account: string, secret: string, keychainPath: string, trustedApplicationPaths: readonly string[]): void;
  macosCredentialAccessIsCurrent(service: string, account: string, keychainPath: string, trustedApplicationPaths: readonly string[]): boolean;
  repairMacosCredentialAccess(service: string, account: string, keychainPath: string, trustedApplicationPaths: readonly string[]): void;
  deleteMacosCredential(service: string, account: string, keychainPath: string): void;
}

export class MacosKeychainUnavailable extends Error {
  readonly code = 'MACOS_KEYCHAIN_UNAVAILABLE';

  constructor() {
    super('macOS Keychain is unavailable on this host');
    this.name = 'MacosKeychainUnavailable';
  }
}

function assertMacos(platform: NodeJS.Platform): void {
  if (platform !== 'darwin') throw new MacosKeychainUnavailable();
}

/** The one native Security.framework owner shared by Core and every bridge. */
export class MacosKeychain {
  constructor(
    private readonly keychainPath: string | null = null,
    private readonly native: MacosKeychainNative = secureNativeFiles,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly trustedApplicationPaths: readonly string[] = [process.execPath],
  ) {}

  has(service: string, account: string): boolean {
    assertMacos(this.platform);
    return this.native.hasMacosCredential(service, account, this.keychainPath ?? '');
  }

  read(service: string, account: string): string | null {
    assertMacos(this.platform);
    return this.native.readMacosCredential(service, account, this.keychainPath ?? '');
  }

  create(service: string, account: string, secret: string): void {
    assertMacos(this.platform);
    this.native.createMacosCredential(service, account, secret, this.keychainPath ?? '', this.trustedApplicationPaths);
  }

  accessIsCurrent(service: string, account: string): boolean {
    assertMacos(this.platform);
    return this.native.macosCredentialAccessIsCurrent(service, account, this.keychainPath ?? '', this.trustedApplicationPaths);
  }

  repairAccess(service: string, account: string): void {
    assertMacos(this.platform);
    this.native.repairMacosCredentialAccess(service, account, this.keychainPath ?? '', this.trustedApplicationPaths);
  }

  delete(service: string, account: string): void {
    assertMacos(this.platform);
    this.native.deleteMacosCredential(service, account, this.keychainPath ?? '');
  }
}

export const macosKeychainNative: MacosKeychainNative = secureNativeFiles;
