/** Absolute runtime inputs for a platform-owned Core service definition. */
export interface CoreServiceDescriptor {
  readonly programArguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly stdoutPath: string;
  readonly stderrPath: string;
}

export type CoreServiceKind = 'macos-launch-agent' | 'windows-task';

/** Native service effects shared by Core installation and Connector wake-up. */
export interface CoreServiceController {
  readonly serviceKind: CoreServiceKind;
  readonly definitionPath: string;
  readonly serviceId: string;
  renderDefinition(descriptor: CoreServiceDescriptor): string;
  readInstalledDefinition(): string | null;
  install(descriptor: CoreServiceDescriptor): Promise<void>;
  kickstart(): Promise<void>;
  /** Stops only the exact descriptor this installer owns. */
  unload(descriptor: CoreServiceDescriptor): Promise<void>;
  removeDefinition(descriptor: CoreServiceDescriptor): void;
  uninstall(descriptor: CoreServiceDescriptor): Promise<void>;
  isLoaded(): Promise<boolean>;
  loadedPid(): Promise<number | null>;
  ownsRuntime(runtime: { readonly pid: number; readonly parentPid?: number | undefined }): Promise<boolean>;
  uninstallRecoveryAction(): string;
}
