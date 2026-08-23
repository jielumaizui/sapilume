import { secureNativeFiles } from './secure-native-files.js';

export interface MacosKeychainNative {
  readMacosCredential(service: string, account: string, keychainPath: string): string | null;
  createMacosCredential(service: string, account: string, secret: string, keychainPath: string): void;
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
  ) {}

  read(service: string, account: string): string | null {
    assertMacos(this.platform);
    return this.native.readMacosCredential(service, account, this.keychainPath ?? '');
  }

  create(service: string, account: string, secret: string): void {
    assertMacos(this.platform);
    this.native.createMacosCredential(service, account, secret, this.keychainPath ?? '');
  }

  delete(service: string, account: string): void {
    assertMacos(this.platform);
    this.native.deleteMacosCredential(service, account, this.keychainPath ?? '');
  }
}

export const macosKeychainNative: MacosKeychainNative = secureNativeFiles;
