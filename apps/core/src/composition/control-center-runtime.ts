import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  RUNTIME_DESCRIPTOR_FILENAME,
  RUNTIME_DESCRIPTOR_SCHEMA_VERSION,
  RuntimeDescriptorSchema,
  type RuntimeDescriptor,
} from '@sapilume/contracts/runtime-descriptor';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';

const RUNTIME_FILE = RUNTIME_DESCRIPTOR_FILENAME;
const LEGACY_BOOTSTRAP_CREDENTIAL_FILE = 'control-center.bootstrap';
const INSTALLATION_IDENTITY_FILE = 'installation.identity.json';

export class InstallationIdentityInvalid extends Error {
  readonly code = 'INSTALLATION_IDENTITY_INVALID';

  constructor(detail: string) {
    super(`Sapilume installation identity is invalid: ${detail}`);
    this.name = 'InstallationIdentityInvalid';
  }
}

export class ControlCenterRuntimeInvalid extends Error {
  readonly code = 'CONTROL_CENTER_RUNTIME_INVALID';

  constructor(detail: string) {
    super(`Sapilume runtime descriptor is invalid: ${detail}`);
    this.name = 'ControlCenterRuntimeInvalid';
  }
}

export interface RegisteredCredentialAccount {
  readonly service: string;
  readonly account: string;
}

interface InstallationIdentityDocument {
  readonly schemaVersion: 1;
  readonly installationId: string;
  readonly credentialAccounts: RegisteredCredentialAccount[];
}

// The on-disk runtime descriptor is a cross-process contract shared with the
// Codex bridges; its schema is owned by @sapilume/contracts.
export type ControlCenterRuntimeDescriptor = RuntimeDescriptor;

/**
 * Platform-level control files used by `sapilume open`. They contain no user
 * content or credentials and let the launcher find the running core and its
 * non-secret Keychain account without opening SQLite.
 */
export class ControlCenterRuntimeFiles {
  private readonly runtimeFile: string;
  private readonly legacyBootstrapCredentialFile: string;
  private readonly installationIdentityFile: string;

  constructor(private readonly dataDir: string) {
    this.runtimeFile = join(dataDir, RUNTIME_FILE);
    this.legacyBootstrapCredentialFile = join(dataDir, LEGACY_BOOTSTRAP_CREDENTIAL_FILE);
    this.installationIdentityFile = join(dataDir, INSTALLATION_IDENTITY_FILE);
  }

  /**
   * Stable, non-secret Keychain account identity. It survives a stopped core
   * and a damaged database so uninstall never has to guess which credentials
   * belong to this data directory.
   */
  private readInstallationDocument(): InstallationIdentityDocument | null {
    try {
      const metadata = lstatSync(this.installationIdentityFile);
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new InstallationIdentityInvalid('identity path is not a regular file');
      }
      const parsed = JSON.parse(readFileSync(this.installationIdentityFile, 'utf8')) as unknown;
      if (typeof parsed !== 'object' || parsed === null) {
        throw new InstallationIdentityInvalid('unsupported or malformed identity document');
      }
      const document = parsed as {
        schemaVersion?: unknown;
        installationId?: unknown;
        credentialAccounts?: unknown;
      };
      const credentialAccounts = document.credentialAccounts ?? [];
      if (
        document.schemaVersion !== 1 ||
        typeof document.installationId !== 'string' ||
        document.installationId.length === 0 ||
        !Array.isArray(credentialAccounts) ||
        credentialAccounts.some(
          (entry) =>
            typeof entry !== 'object' ||
            entry === null ||
            typeof (entry as { service?: unknown }).service !== 'string' ||
            (entry as { service: string }).service.length === 0 ||
            typeof (entry as { account?: unknown }).account !== 'string' ||
            (entry as { account: string }).account.length === 0,
        )
      ) {
        throw new InstallationIdentityInvalid('unsupported or malformed identity document');
      }
      return {
        schemaVersion: 1,
        installationId: document.installationId,
        credentialAccounts: credentialAccounts as RegisteredCredentialAccount[],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      if (error instanceof InstallationIdentityInvalid) {
        throw error;
      }
      throw new InstallationIdentityInvalid(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  readInstallationIdentity(): string | null {
    return this.readInstallationDocument()?.installationId ?? null;
  }

  listCredentialAccounts(): RegisteredCredentialAccount[] {
    return [...(this.readInstallationDocument()?.credentialAccounts ?? [])];
  }

  ensureInstallationIdentity(installationId: string): void {
    const existing = this.readInstallationDocument();
    if (existing !== null) {
      if (existing.installationId !== installationId) {
        throw new InstallationIdentityInvalid(
          `identity file names ${existing.installationId}, database names ${installationId}`,
        );
      }
      return;
    }
    this.persistInstallationDocument({
      schemaVersion: 1,
      installationId,
      credentialAccounts: [],
    });
  }

  recordCredentialAccount(service: string, account: string): void {
    const document = this.readInstallationDocument();
    if (document === null) {
      throw new InstallationIdentityInvalid('identity document is missing');
    }
    if (
      document.credentialAccounts.some(
        (entry) => entry.service === service && entry.account === account,
      )
    ) {
      return;
    }
    this.persistInstallationDocument({
      ...document,
      credentialAccounts: [...document.credentialAccounts, { service, account }],
    });
  }

  forgetCredentialAccount(service: string, account: string): void {
    const document = this.readInstallationDocument();
    if (document === null) {
      return;
    }
    const credentialAccounts = document.credentialAccounts.filter(
      (entry) => entry.service !== service || entry.account !== account,
    );
    if (credentialAccounts.length === document.credentialAccounts.length) {
      return;
    }
    this.persistInstallationDocument({ ...document, credentialAccounts });
  }

  private persistInstallationDocument(document: InstallationIdentityDocument): void {
    mkdirSync(this.dataDir, { recursive: true });
    const temporary = `${this.installationIdentityFile}.${randomUUID()}.tmp`;
    this.writeAtomicControlFile(
      this.installationIdentityFile,
      temporary,
      `${JSON.stringify(document)}\n`,
    );
  }

  clearLegacyBootstrapCredential(): void {
    try {
      const metadata = lstatSync(this.legacyBootstrapCredentialFile);
      if (!metadata.isFile() && !metadata.isSymbolicLink()) {
        throw new Error('LEGACY_BOOTSTRAP_CREDENTIAL_UNSAFE_TYPE');
      }
      unlinkSync(this.legacyBootstrapCredentialFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
  }

  publish(
    input: Omit<ControlCenterRuntimeDescriptor, 'schemaVersion'>,
  ): ControlCenterRuntimeDescriptor {
    mkdirSync(this.dataDir, { recursive: true });
    const descriptor = RuntimeDescriptorSchema.parse({
      schemaVersion: RUNTIME_DESCRIPTOR_SCHEMA_VERSION,
      ...input,
    });
    const temporary = `${this.runtimeFile}.${descriptor.runtimeId}.tmp`;
    this.writeAtomicControlFile(this.runtimeFile, temporary, JSON.stringify(descriptor));
    return descriptor;
  }

  private writeAtomicControlFile(target: string, temporary: string, content: string): void {
    try {
      writeFileSync(temporary, content, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      // Set final permissions before the atomic publication so a reader can
      // never observe the new document with intermediate permissions.
      chmodSync(temporary, 0o600);
      renameSync(temporary, target);
    } catch (error) {
      cleanupAndRethrow(error, 'control file publication failed and its temporary file remained', [
        () => rmSync(temporary, { force: true }),
      ]);
    }
  }

  read(): ControlCenterRuntimeDescriptor | null {
    try {
      const parsed = JSON.parse(readFileSync(this.runtimeFile, 'utf8')) as unknown;
      const result = RuntimeDescriptorSchema.safeParse(parsed);
      if (!result.success) {
        throw new ControlCenterRuntimeInvalid('descriptor failed schema validation');
      }
      return result.data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      if (error instanceof ControlCenterRuntimeInvalid) {
        throw error;
      }
      throw new ControlCenterRuntimeInvalid(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  clear(runtimeId: string): void {
    const current = this.read();
    if (current?.runtimeId === runtimeId) {
      rmSync(this.runtimeFile, { force: true });
    }
  }
}
