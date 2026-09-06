import { secureNativeFiles, type WindowsCoreTaskRecord } from './secure-native-files.js';

export type { WindowsCoreTaskRecord } from './secure-native-files.js';

export interface WindowsDesktopNative {
  readWindowsCredential(targetName: string): string | null;
  inspectWindowsCredential(targetName: string): boolean;
  createWindowsCredential(targetName: string, secret: string): void;
  deleteWindowsCredential(targetName: string): void;
  describeWindowsCoreTask(definitionRef: string): WindowsCoreTaskRecord | null;
  installWindowsCoreTask(definitionRef: string, program: string, argumentLine: string, workingDirectory: string, metadata: string): void;
  replaceWindowsCoreTaskIfExact(
    definitionRef: string,
    previousProgram: string,
    previousArgumentLine: string,
    previousWorkingDirectory: string,
    previousMetadata: string,
    program: string,
    argumentLine: string,
    workingDirectory: string,
    metadata: string,
  ): void;
  runWindowsCoreTask(definitionRef: string, program: string, argumentLine: string, workingDirectory: string, metadata: string): void;
  stopWindowsCoreTask(definitionRef: string, program: string, argumentLine: string, workingDirectory: string, metadata: string): void;
  removeWindowsCoreTaskIfExact(definitionRef: string, program: string, argumentLine: string, workingDirectory: string, metadata: string): void;
}

export class WindowsDesktopUnavailable extends Error {
  readonly code = 'WINDOWS_DESKTOP_UNAVAILABLE';

  constructor() {
    super('Windows desktop lifecycle is unavailable on this host');
    this.name = 'WindowsDesktopUnavailable';
  }
}

function assertWindows(platform: NodeJS.Platform): void {
  if (platform !== 'win32') throw new WindowsDesktopUnavailable();
}

/** A deterministic Generic Credential target shared by Core and all bridges. */
export function windowsCredentialTargetName(service: string, account: string): string {
  return `Sapilume/${encodeURIComponent(service)}/${encodeURIComponent(account)}`;
}

/**
 * The one Credential Manager port. It keeps raw native calls out of Core and
 * bridges, and prevents platform fallbacks from silently changing the secret
 * owner or target namespace.
 */
export class WindowsCredentialManager {
  constructor(
    private readonly native: Pick<
      WindowsDesktopNative,
      'readWindowsCredential' | 'inspectWindowsCredential' | 'createWindowsCredential' | 'deleteWindowsCredential'
    > = secureNativeFiles,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  read(service: string, account: string): string | null {
    assertWindows(this.platform);
    return this.native.readWindowsCredential(windowsCredentialTargetName(service, account));
  }

  inspect(service: string, account: string): boolean {
    assertWindows(this.platform);
    return this.native.inspectWindowsCredential(windowsCredentialTargetName(service, account));
  }

  create(service: string, account: string, secret: string): void {
    assertWindows(this.platform);
    this.native.createWindowsCredential(windowsCredentialTargetName(service, account), secret);
  }

  delete(service: string, account: string): void {
    assertWindows(this.platform);
    this.native.deleteWindowsCredential(windowsCredentialTargetName(service, account));
  }
}

export const windowsDesktopNative: WindowsDesktopNative = secureNativeFiles;
