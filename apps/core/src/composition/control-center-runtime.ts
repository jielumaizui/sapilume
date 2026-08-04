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
import { z } from 'zod';

const RUNTIME_SCHEMA_VERSION = 1;
const RUNTIME_FILE = 'control-center.runtime.json';
const LEGACY_BOOTSTRAP_CREDENTIAL_FILE = 'control-center.bootstrap';

const ControlCenterRuntimeDescriptorSchema = z
  .object({
    schemaVersion: z.literal(RUNTIME_SCHEMA_VERSION),
    runtimeId: z.string().min(1),
    installationId: z.string().min(1),
    pid: z.number().int().positive(),
    port: z.number().int().min(1).max(65535),
    canonicalUrl: z.url(),
    startedAtMs: z.number().int().nonnegative(),
  })
  .strict()
  .refine(
    (descriptor) => {
      const url = new URL(descriptor.canonicalUrl);
      return url.protocol === 'http:' && Number(url.port) === descriptor.port;
    },
    { message: 'runtime URL and port must agree' },
  );

export type ControlCenterRuntimeDescriptor = z.infer<
  typeof ControlCenterRuntimeDescriptorSchema
>;

/**
 * Platform-level control files used by `sapilume open`. They contain no user
 * content or credentials and let the launcher find the running core and its
 * non-secret Keychain account without opening SQLite.
 */
export class ControlCenterRuntimeFiles {
  private readonly runtimeFile: string;
  private readonly legacyBootstrapCredentialFile: string;

  constructor(private readonly dataDir: string) {
    this.runtimeFile = join(dataDir, RUNTIME_FILE);
    this.legacyBootstrapCredentialFile = join(dataDir, LEGACY_BOOTSTRAP_CREDENTIAL_FILE);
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
    input: Omit<ControlCenterRuntimeDescriptor, 'schemaVersion' | 'runtimeId'>,
  ): ControlCenterRuntimeDescriptor {
    mkdirSync(this.dataDir, { recursive: true });
    const descriptor = ControlCenterRuntimeDescriptorSchema.parse({
      schemaVersion: RUNTIME_SCHEMA_VERSION,
      runtimeId: randomUUID(),
      ...input,
    });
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
      const result = ControlCenterRuntimeDescriptorSchema.safeParse(parsed);
      return result.success ? result.data : null;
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
