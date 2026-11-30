import { execFile } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { MacosCoreService, ProcessLaunchctlRunner } from '@sapilume/agent-connector-bridge/macos-core-service';
import { MacosKeychain, macosKeychainNative } from '@sapilume/agent-connector-bridge/macos-keychain';
import { AGENT_BINDING_CREDENTIAL_SERVICE, CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import { macosAgentCliEnvironment } from '../adapters/agent-connector/cli-process-invocation.js';
import { clineMacosNativeHost } from '../adapters/cline/platform/cline-macos-native-host.js';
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

function openCodeExecutableOnPath(environment: NodeJS.ProcessEnv = process.env): string | null {
  for (const directory of (environment['PATH'] ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    try {
      const executable = realpathSync(join(directory, 'opencode'));
      if (statSync(executable).isFile()) {
        accessSync(executable, constants.X_OK);
        return executable;
      }
    } catch {
      // A missing or non-executable candidate is not a trusted application.
    }
  }
  return null;
}

function isConnectorCredential(service: string): boolean {
  return service === CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE || service === AGENT_BINDING_CREDENTIAL_SERVICE;
}

function errorCode(error: unknown): string | null {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : null;
}

export class MacosSecureCredentialStore implements InstallationCredentialStore {
  constructor(
    private readonly owner: MacosCredentialOwner = new MacosKeychain(),
    private readonly connectorOwner: MacosCredentialOwner = owner,
  ) {}

  private credentialOwner(service: string): MacosCredentialOwner {
    return isConnectorCredential(service) ? this.connectorOwner : this.owner;
  }

  isPresent(service: string, account: string): boolean {
    return this.credentialOwner(service).has(service, account);
  }

  async read(service: string, account: string): Promise<string | null> {
    return this.credentialOwner(service).read(service, account);
  }

  async inspect(service: string, account: string): Promise<CredentialAccessObservation> {
    const owner = this.credentialOwner(service);
    if (!owner.has(service, account)) return { presence: 'ABSENT', accessPolicy: 'CURRENT' };
    return { presence: 'PRESENT', accessPolicy: owner.accessIsCurrent(service, account) ? 'CURRENT' : 'DRIFTED' };
  }

  async repairAccess(service: string, account: string): Promise<void> {
    this.credentialOwner(service).repairAccess(service, account);
  }

  async create(service: string, account: string, secret: string): Promise<void> {
    try {
      this.credentialOwner(service).create(service, account, secret);
    } catch (error) {
      if (errorCode(error) === 'SECURE_CREDENTIAL_ALREADY_EXISTS') {
        throw new SecureCredentialAlreadyExists();
      }
      throw error;
    }
  }

  async delete(service: string, account: string): Promise<void> {
    this.credentialOwner(service).delete(service, account);
  }
}

/** Connector credentials admit exact native plugin hosts; model and search credentials remain Core-only. */
export function macosCredentialStoreForRuntime(
  keychainPath: string | null,
  coreExecutablePath: string,
  environment: NodeJS.ProcessEnv = process.env,
): MacosSecureCredentialStore {
  const coreOwner = new MacosKeychain(keychainPath, macosKeychainNative, process.platform, [coreExecutablePath]);
  const nativeHosts = [openCodeExecutableOnPath(environment), clineMacosNativeHost(environment)].filter((path): path is string => path !== null);
  const connectorOwner =
    nativeHosts.length === 0
      ? coreOwner
      : new MacosKeychain(keychainPath, macosKeychainNative, process.platform, [...new Set([coreExecutablePath, ...nativeHosts])]);
  return new MacosSecureCredentialStore(coreOwner, connectorOwner);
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

  constructor(credentials?: SecureCredentialStore) {
    this.credentials = credentials ?? macosCredentialStoreForRuntime(null, process.execPath, macosAgentCliEnvironment(process.env));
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
    const node = layout.stableRuntimeEntrypointPath;
    return macosCredentialStoreForRuntime(null, node, macosAgentCliEnvironment(process.env, node));
  }

  createCoreLauncher(layout: InstallLayout): CoreLauncher {
    return new MacosCoreService(
      { definitionPath: layout.coreServiceDefinitionPath, serviceId: layout.coreServiceId },
      new ProcessLaunchctlRunner(config.launchctlTimeoutMs.value),
    );
  }
}
