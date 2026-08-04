export interface SecureCredentialStore {
  read(service: string, account: string): Promise<string | null>;
  create(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
}

export class SecureCredentialAlreadyExists extends Error {
  readonly code = 'SECURE_CREDENTIAL_ALREADY_EXISTS';

  constructor() {
    super('SECURE_CREDENTIAL_ALREADY_EXISTS');
    this.name = 'SecureCredentialAlreadyExists';
  }
}

/** In-memory implementation of the OS credential boundary for isolated tests. */
export class InMemorySecureCredentialStore implements SecureCredentialStore {
  private readonly values = new Map<string, string>();

  private key(service: string, account: string): string {
    return `${service}\u0000${account}`;
  }

  read(service: string, account: string): Promise<string | null> {
    return Promise.resolve(this.values.get(this.key(service, account)) ?? null);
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
 * F0-01 only needs a data directory and browser opening; the current-user
 * launcher arrives with its F0-11 distribution consumer.
 */
export interface PlatformAdapter {
  readonly kind: string;
  readonly credentials: SecureCredentialStore;
  defaultDataDir(): string;
  openBrowser(url: string): Promise<void>;
}

/** Test/development adapter: no OS side effects, records opened URLs. */
export class FakePlatformAdapter implements PlatformAdapter {
  readonly kind = 'fake';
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
