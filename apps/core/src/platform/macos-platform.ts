import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { MacosCoreService, ProcessLaunchctlRunner } from '@sapilume/agent-connector-bridge/macos-core-service';
import { MacosKeychain } from '@sapilume/agent-connector-bridge/macos-keychain';
import { type InstallLayout, resolveInstallLayout } from '../composition/install-layout.js';
import { config } from '../config.js';
import { type CoreLauncher, type InstallLifecyclePlatformAdapter, SecureCredentialAlreadyExists, type SecureCredentialStore } from './platform-adapter.js';

const execFileAsync = promisify(execFile);

export type MacosCredentialOwner = Pick<MacosKeychain, 'read' | 'create' | 'delete'>;

function errorCode(error: unknown): string | null {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : null;
}

export class MacosSecureCredentialStore implements SecureCredentialStore {
  constructor(private readonly owner: MacosCredentialOwner = new MacosKeychain()) {}

  async read(service: string, account: string): Promise<string | null> {
    return this.owner.read(service, account);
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

  createCoreLauncher(layout: InstallLayout): CoreLauncher {
    return new MacosCoreService(
      { definitionPath: layout.coreServiceDefinitionPath, serviceId: layout.coreServiceId },
      new ProcessLaunchctlRunner(config.launchctlTimeoutMs.value),
    );
  }
}
