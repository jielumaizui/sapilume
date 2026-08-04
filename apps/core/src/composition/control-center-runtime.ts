import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const RUNTIME_SCHEMA_VERSION = 1;
const RUNTIME_FILE = 'control-center.runtime.json';
const BOOTSTRAP_CREDENTIAL_FILE = 'control-center.bootstrap';

export interface ControlCenterRuntimeDescriptor {
  schemaVersion: 1;
  runtimeId: string;
  pid: number;
  port: number;
  canonicalUrl: string;
  startedAtMs: number;
}

function isRuntimeDescriptor(value: unknown): value is ControlCenterRuntimeDescriptor {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<ControlCenterRuntimeDescriptor>;
  if (
    candidate.schemaVersion !== RUNTIME_SCHEMA_VERSION ||
    typeof candidate.runtimeId !== 'string' ||
    !Number.isInteger(candidate.pid) ||
    !Number.isInteger(candidate.port) ||
    typeof candidate.canonicalUrl !== 'string' ||
    typeof candidate.startedAtMs !== 'number'
  ) {
    return false;
  }
  try {
    const url = new URL(candidate.canonicalUrl);
    return url.protocol === 'http:' && Number(url.port) === candidate.port;
  } catch {
    return false;
  }
}

/**
 * Platform-level control files used by `sapilume open`. They contain no user
 * content and let the launcher find/authenticate the running core without
 * opening SQLite. The long-lived credential is mode 0600 and never appears
 * in the URL; the browser receives only a short-lived, one-time fragment.
 */
export class ControlCenterRuntimeFiles {
  private readonly runtimeFile: string;
  private readonly bootstrapCredentialFile: string;

  constructor(private readonly dataDir: string) {
    this.runtimeFile = join(dataDir, RUNTIME_FILE);
    this.bootstrapCredentialFile = join(dataDir, BOOTSTRAP_CREDENTIAL_FILE);
  }

  ensureBootstrapCredential(): string {
    mkdirSync(this.dataDir, { recursive: true });
    const existing = this.readBootstrapCredential();
    if (existing) {
      chmodSync(this.bootstrapCredentialFile, 0o600);
      return existing;
    }
    const credential = randomBytes(32).toString('base64url');
    try {
      writeFileSync(this.bootstrapCredentialFile, credential, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      const raced = this.readBootstrapCredential();
      if (!raced) {
        throw new Error('CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_INVALID');
      }
      return raced;
    }
    chmodSync(this.bootstrapCredentialFile, 0o600);
    return credential;
  }

  readBootstrapCredential(): string | null {
    try {
      const value = readFileSync(this.bootstrapCredentialFile, 'utf8').trim();
      return value.length >= 32 ? value : null;
    } catch {
      return null;
    }
  }

  publish(
    input: Omit<ControlCenterRuntimeDescriptor, 'schemaVersion' | 'runtimeId'>,
  ): ControlCenterRuntimeDescriptor {
    mkdirSync(this.dataDir, { recursive: true });
    const descriptor: ControlCenterRuntimeDescriptor = {
      schemaVersion: RUNTIME_SCHEMA_VERSION,
      runtimeId: randomUUID(),
      ...input,
    };
    const temporary = `${this.runtimeFile}.${descriptor.runtimeId}.tmp`;
    writeFileSync(temporary, JSON.stringify(descriptor), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(temporary, this.runtimeFile);
    chmodSync(this.runtimeFile, 0o600);
    return descriptor;
  }

  read(): ControlCenterRuntimeDescriptor | null {
    try {
      const parsed = JSON.parse(readFileSync(this.runtimeFile, 'utf8')) as unknown;
      return isRuntimeDescriptor(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  clear(runtimeId: string): void {
    const current = this.read();
    if (current?.runtimeId === runtimeId) {
      rmSync(this.runtimeFile, { force: true });
    }
  }
}
