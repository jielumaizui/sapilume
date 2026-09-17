import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { MacosCoreService, ProcessLaunchctlRunner } from '@sapilume/agent-connector-bridge/macos-core-service';
import { MacosKeychain, macosKeychainNative } from '@sapilume/agent-connector-bridge/macos-keychain';
import { type InstallLayout, resolveInstallLayout } from '../composition/install-layout.js';
import { config } from '../config.js';
import {
  type CoreLauncher,
  type CredentialAccessObservation,
  type InstallationCredentialStore,
  type InstallLifecyclePlatformAdapter,
  SecureCredentialAlreadyExists,
  type SecureCredentialStore,
} from './platform-adapter.js';

const execFileAsync = promisify(execFile);

export type MacosCredentialOwner = Pick<MacosKeychain, 'has' | 'read' | 'create' | 'accessIsCurrent' | 'repairAccess' | 'delete'>;

function errorCode(error: unknown): string | null {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : null;
}

export class MacosSecureCredentialStore implements InstallationCredentialStore {
  constructor(private readonly owner: MacosCredentialOwner = new MacosKeychain()) {}

  isPresent(service: string, account: string): boolean {
    return this.owner.has(service, account);
  }

  async read(service: string, account: string): Promise<string | null> {
    return this.owner.read(service, account);
  }

  async inspect(service: string, account: string): Promise<CredentialAccessObservation> {
    if (!this.owner.has(service, account)) return { presence: 'ABSENT', accessPolicy: 'CURRENT' };
    return { presence: 'PRESENT', accessPolicy: this.owner.accessIsCurrent(service, account) ? 'CURRENT' : 'DRIFTED' };
  }

  async repairAccess(service: string, account: string): Promise<void> {
    this.owner.repairAccess(service, account);
  }

  async create(service: string, account: string, secret: string): Promise<void> {
    try {
      this.owner.create(service, account, secret);
    } catch (error) {
      if (errorCode(error) === 'SECURE_CREDENTIAL_ALREADY_EXISTS') {
        throw new SecureCredentialAlreadyExists();
      }
      throw error;
    }
  }

  async delete(service: string, account: string): Promise<void> {
    this.owner.delete(service, account);
  }
}

/**
 * macOS owns its data root, Keychain access, browser opening and Core-service
 * lifecycle. Browser handoff may include a short-lived bootstrap fragment;
 * long-lived credentials and cookies never cross this seam.
 */
export class MacosPlatformAdapter implements InstallLifecyclePlatformAdapter {
  readonly kind = 'macos';
  readonly credentialStoreLabel = 'Keychain';
  readonly credentials: SecureCredentialStore;

  constructor(credentials: SecureCredentialStore = new MacosSecureCredentialStore()) {
    this.credentials = credentials;
  }

  defaultDataDir(): string {
    return join(homedir(), 'Library', 'Application Support', 'Sapilume');
  }

  async openBrowser(url: string): Promise<void> {
    await execFileAsync('open', [url]);
  }

  resolveInstallLayout(env: NodeJS.ProcessEnv = process.env, dataDirOverride?: string): InstallLayout {
    return resolveInstallLayout(env, dataDirOverride);
  }

  installationCredentials(layout: InstallLayout): InstallationCredentialStore {
    return new MacosSecureCredentialStore(new MacosKeychain(null, macosKeychainNative, process.platform, [layout.stableRuntimeEntrypointPath]));
  }

  createCoreLauncher(layout: InstallLayout): CoreLauncher {
    return new MacosCoreService(
      { definitionPath: layout.coreServiceDefinitionPath, serviceId: layout.coreServiceId },
      new ProcessLaunchctlRunner(config.launchctlTimeoutMs.value),
    );
  }
}
