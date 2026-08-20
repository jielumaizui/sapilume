import type { CoreServiceController } from '@sapilume/agent-connector-bridge/core-service';
import type { InstallLayout } from '../../apps/core/src/composition/install-layout.js';
import type { InstallationLifecycleStore } from '../../apps/core/src/composition/installation-lifecycle-store.js';
import type { StartCoreOptions } from '../../apps/core/src/composition/root.js';
import type { SecureCredentialStore } from '../../apps/core/src/platform/platform-adapter.js';

export function resolveE2EInstallLayout(installationRoot: string): InstallLayout;

export class E2ECoreService implements CoreServiceController {
  readonly serviceKind: 'macos-launch-agent' | 'windows-task';
  readonly serviceId: string;
  readonly definitionPath: string;
  constructor(layout: InstallLayout);
  renderDefinition(): string;
  readInstalledDefinition(): string;
  install(): Promise<void>;
  kickstart(): Promise<void>;
  unload(): Promise<void>;
  removeDefinition(): void;
  uninstall(): Promise<void>;
  isLoaded(): Promise<boolean>;
  loadedPid(): Promise<number>;
  ownsRuntime(): Promise<boolean>;
  uninstallRecoveryAction(): string;
}

export function acquireE2EInstalledCore(input: {
  readonly installationRoot: string;
  readonly requestedPort?: number;
  readonly credentials: SecureCredentialStore;
}): Promise<{
  readonly dataDir: string;
  readonly layout: InstallLayout;
  readonly store: InstallationLifecycleStore;
  readonly lifecycle: NonNullable<StartCoreOptions['lifecycle']>;
  readonly release: () => void;
}>;
