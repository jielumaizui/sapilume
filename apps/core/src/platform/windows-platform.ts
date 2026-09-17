import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { WindowsCoreService } from '@sapilume/agent-connector-bridge/windows-core-service';
import { WindowsCredentialManager, type WindowsDesktopNative } from '@sapilume/agent-connector-bridge/windows-desktop';
import { type InstallLayout, resolveWindowsInstallLayout } from '../composition/install-layout.js';
import {
  type CoreLauncher,
  type CredentialAccessObservation,
  type InstallationCredentialStore,
  type InstallLifecyclePlatformAdapter,
  SecureCredentialAlreadyExists,
} from './platform-adapter.js';

const execFileAsync = promisify(execFile);

export class WindowsSecureCredentialStore implements InstallationCredentialStore {
  constructor(private readonly credentials: Pick<WindowsCredentialManager, 'read' | 'inspect' | 'create' | 'delete'>) {}

  isPresent(service: string, account: string): boolean {
    return this.credentials.inspect(service, account);
  }

  async read(service: string, account: string): Promise<string | null> {
    return this.credentials.read(service, account);
  }

  async inspect(service: string, account: string): Promise<CredentialAccessObservation> {
    return { presence: this.credentials.inspect(service, account) ? 'PRESENT' : 'ABSENT', accessPolicy: 'CURRENT' };
  }

  async repairAccess(_service: string, _account: string): Promise<void> {}

  async create(service: string, account: string, secret: string): Promise<void> {
    try {
      this.credentials.create(service, account, secret);
    } catch (error) {
      if ((error as { code?: unknown }).code === 'SECURE_CREDENTIAL_ALREADY_EXISTS') {
        throw new SecureCredentialAlreadyExists();
      }
      throw error;
    }
  }

  async delete(service: string, account: string): Promise<void> {
    this.credentials.delete(service, account);
  }
}

/** Windows native lifecycle composition: Credential Manager + Task Scheduler. */
export class WindowsPlatformAdapter implements InstallLifecyclePlatformAdapter {
  readonly kind = 'windows';
  readonly credentialStoreLabel = 'Credential Manager';
  readonly credentials: WindowsSecureCredentialStore;

  constructor(
    readonly platform: NodeJS.Platform = process.platform,
    credentialManager: WindowsCredentialManager = new WindowsCredentialManager(undefined, platform),
    private readonly taskNative?: Pick<
      WindowsDesktopNative,
      | 'describeWindowsCoreTask'
      | 'installWindowsCoreTask'
      | 'replaceWindowsCoreTaskIfExact'
      | 'runWindowsCoreTask'
      | 'stopWindowsCoreTask'
      | 'removeWindowsCoreTaskIfExact'
    >,
  ) {
    this.credentials = new WindowsSecureCredentialStore(credentialManager);
  }

  defaultDataDir(): string {
    const homeDir = process.env['USERPROFILE'] ?? homedir();
    return win32.join(process.env['LOCALAPPDATA'] ?? win32.join(homeDir, 'AppData', 'Local'), 'Sapilume');
  }

  async openBrowser(url: string): Promise<void> {
    await execFileAsync('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true });
  }

  resolveInstallLayout(env: NodeJS.ProcessEnv = process.env, dataDirOverride?: string): InstallLayout {
    return resolveWindowsInstallLayout(env, dataDirOverride);
  }

  installationCredentials(_layout: InstallLayout): InstallationCredentialStore {
    return this.credentials;
  }

  createCoreLauncher(layout: InstallLayout): CoreLauncher {
    return new WindowsCoreService({ definitionRef: layout.coreServiceDefinitionPath, serviceId: layout.coreServiceId }, this.taskNative);
  }
}
