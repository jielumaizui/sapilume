import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import type { InstallLayout } from '../composition/install-layout.js';

export interface SecureCredentialStore {
  read(service: string, account: string): Promise<string | null>;
  create(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
  /** Metadata-only presence check for an atomic model-route decision. */
  isPresent?(service: string, account: string): boolean;
}

export interface CredentialAccessObservation {
  readonly presence: 'ABSENT' | 'PRESENT';
  readonly accessPolicy: 'CURRENT' | 'DRIFTED';
}

/** Metadata-only lifecycle seam; it never materializes a secret to test presence or ACL health. */
export interface InstallationCredentialStore extends SecureCredentialStore {
  isPresent(service: string, account: string): boolean;
  inspect(service: string, account: string): Promise<CredentialAccessObservation>;
  repairAccess(service: string, account: string): Promise<void>;
}

export class SecureCredentialAlreadyExists extends Error {
  readonly code = 'SECURE_CREDENTIAL_ALREADY_EXISTS';

  constructor() {
    super('SECURE_CREDENTIAL_ALREADY_EXISTS');
    this.name = 'SecureCredentialAlreadyExists';
  }
}

/** In-memory implementation of the OS credential boundary for isolated tests. */
export class InMemorySecureCredentialStore implements InstallationCredentialStore {
  private readonly values = new Map<string, string>();

  private key(service: string, account: string): string {
    return `${service}\u0000${account}`;
  }

  read(service: string, account: string): Promise<string | null> {
    return Promise.resolve(this.values.get(this.key(service, account)) ?? null);
  }

  isPresent(service: string, account: string): boolean {
    return this.values.has(this.key(service, account));
  }

  inspect(service: string, account: string): Promise<CredentialAccessObservation> {
    return Promise.resolve({
      presence: this.values.has(this.key(service, account)) ? 'PRESENT' : 'ABSENT',
      accessPolicy: 'CURRENT',
    });
  }

  repairAccess(_service: string, _account: string): Promise<void> {
    return Promise.resolve();
  }

  create(service: string, account: string, secret: string): Promise<void> {
    const credentialKey = this.key(service, account);
    if (this.values.has(credentialKey)) {
      return Promise.reject(new SecureCredentialAlreadyExists());
    }
    this.values.set(credentialKey, secret);
    return Promise.resolve();
  }

  delete(service: string, account: string): Promise<void> {
    this.values.delete(this.key(service, account));
    return Promise.resolve();
  }
}

/**
 * Platform Adapter seam. Domain and application code never hardcode OS
 * paths, browser commands or launcher mechanics; they depend on this port.
 * Installation lifecycle capabilities are exposed separately below.
 */
export interface PlatformAdapter {
  readonly kind: string;
  /** User-facing name of the one native credential owner on this platform. */
  readonly credentialStoreLabel: string;
  readonly credentials: SecureCredentialStore;
  defaultDataDir(): string;
  openBrowser(url: string): Promise<void>;
}

export type CoreLaunchDescriptor = CoreServiceDescriptor;
export type CoreLauncher = CoreServiceController;

/**
 * A host platform permitted to own installation lifecycle effects. It is
 * deliberately narrower than PlatformAdapter so isolated Core tests cannot
 * create a current-user startup object by accident.
 */
export interface InstallLifecyclePlatformAdapter extends PlatformAdapter {
  resolveInstallLayout(env?: NodeJS.ProcessEnv, dataDirOverride?: string): InstallLayout;
  installationCredentials(layout: InstallLayout): InstallationCredentialStore;
  createCoreLauncher(layout: InstallLayout): CoreLauncher;
}

export function isInstallLifecyclePlatformAdapter(platform: PlatformAdapter): platform is InstallLifecyclePlatformAdapter {
  return (
    'resolveInstallLayout' in platform &&
    typeof platform.resolveInstallLayout === 'function' &&
    'installationCredentials' in platform &&
    typeof platform.installationCredentials === 'function' &&
    'createCoreLauncher' in platform &&
    typeof platform.createCoreLauncher === 'function'
  );
}

/** Test/development adapter: no OS side effects, records opened URLs. */
export class FakePlatformAdapter implements PlatformAdapter {
  readonly kind = 'fake';
  readonly credentialStoreLabel = 'test credential store';
  readonly openedUrls: string[] = [];
  readonly credentials: SecureCredentialStore;

  constructor(
    private readonly dataDir: string,
    credentials: SecureCredentialStore = new InMemorySecureCredentialStore(),
  ) {
    this.credentials = credentials;
  }

  defaultDataDir(): string {
    return this.dataDir;
  }

  openBrowser(url: string): Promise<void> {
    this.openedUrls.push(url);
    return Promise.resolve();
  }
}
