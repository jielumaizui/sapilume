import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import {
  WindowsCoreService,
} from '@sapilume/agent-connector-bridge/windows-core-service';
import {
  WindowsCredentialManager,
  type WindowsDesktopNative,
} from '@sapilume/agent-connector-bridge/windows-desktop';
import {
  SecureCredentialAlreadyExists,
  type CoreLauncher,
  type InstallLifecyclePlatformAdapter,
  type SecureCredentialStore,
} from './platform-adapter.js';
import { resolveWindowsInstallLayout, type InstallLayout } from '../composition/install-layout.js';

const execFileAsync = promisify(execFile);

export class WindowsSecureCredentialStore implements SecureCredentialStore {
  constructor(private readonly credentials: Pick<WindowsCredentialManager, 'read' | 'create' | 'delete'>) {}

  async read(service: string, account: string): Promise<string | null> {
    return this.credentials.read(service, account);
  }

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
  readonly credentials: SecureCredentialStore;

  constructor(
    readonly platform: NodeJS.Platform = process.platform,
    credentialManager: WindowsCredentialManager = new WindowsCredentialManager(undefined, platform),
    private readonly taskNative?: Pick<WindowsDesktopNative,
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

  resolveInstallLayout(
    env: NodeJS.ProcessEnv = process.env,
    dataDirOverride?: string,
  ): InstallLayout {
    return resolveWindowsInstallLayout(env, dataDirOverride);
  }

  createCoreLauncher(layout: InstallLayout): CoreLauncher {
    return new WindowsCoreService(
      { definitionRef: layout.coreServiceDefinitionPath, serviceId: layout.coreServiceId },
      this.taskNative,
    );
  }
}
