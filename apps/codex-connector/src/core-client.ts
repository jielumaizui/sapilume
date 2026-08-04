import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE,
  CONNECTOR_CONTRACT_VERSION,
  ConnectorInternalErrorSchema,
  ConnectorStatusResponseSchema,
  type ConnectorStatusResponse,
} from '@sapilume/contracts/connector-contract';
import {
  RUNTIME_DESCRIPTOR_FILENAME,
  RuntimeDescriptorSchema,
  type RuntimeDescriptor,
} from '@sapilume/contracts/runtime-descriptor';

export class CoreClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CoreClientError';
  }
}

/** Credential read seam so tests never touch a real Keychain. */
export type CredentialReader = (service: string, account: string) => Promise<string | null>;

const STATUS_REQUEST_TIMEOUT_MS = 2000;

function defaultCredentialReader(service: string, account: string): Promise<string | null> {
  return new Promise((resolveRead, rejectRead) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      { timeout: 5000 },
      (error, stdout) => {
        if (error) {
          const code = (error as { code?: string | number }).code;
          const message = String(error.message);
          if (code === 44 || /could not be found/i.test(message)) {
            resolveRead(null);
            return;
          }
          rejectRead(
            new CoreClientError(
              'CONNECTOR_BOOTSTRAP_CREDENTIAL_UNREADABLE',
              `could not read the InstallationBootstrapCredential: ${message}`,
            ),
          );
          return;
        }
        resolveRead(stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout);
      },
    );
  });
}

export function defaultConnectorDataDir(): string {
  return join(homedir(), 'Library', 'Application Support', 'Sapilume');
}

/**
 * Thin, stateless client for the core's internal connector routes. It
 * discovers the running core through the published runtime descriptor and
 * authenticates with the Keychain-held InstallationBootstrapCredential —
 * never through URLs, files or command-line arguments.
 */
export class CoreClient {
  private constructor(
    private readonly port: number,
    private readonly credential: string,
  ) {}

  static async connect(options: {
    dataDir?: string | undefined;
    credentialReader?: CredentialReader | undefined;
  }): Promise<CoreClient> {
    const dataDir = options.dataDir ?? defaultConnectorDataDir();
    const descriptor = readRuntimeDescriptor(dataDir);
    const credentialReader = options.credentialReader ?? defaultCredentialReader;
    const credential = await credentialReader(
      CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE,
      descriptor.installationId,
    );
    if (credential === null || credential.length < 32) {
      throw new CoreClientError(
        'CONNECTOR_BOOTSTRAP_CREDENTIAL_MISSING',
        'The InstallationBootstrapCredential is missing; start Sapilume core once to recreate it',
      );
    }
    return new CoreClient(descriptor.port, credential);
  }

  async connectorStatus(): Promise<ConnectorStatusResponse> {
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${this.port}/internal/v1/bootstrap/status`, {
        headers: {
          'x-sapilume-connector-bootstrap': this.credential,
          'x-sapilume-contract-version': String(CONNECTOR_CONTRACT_VERSION),
        },
        signal: AbortSignal.timeout(STATUS_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new CoreClientError(
        'CORE_UNREACHABLE',
        'Sapilume core is not reachable; start it with `sapilume serve` or `sapilume open`',
      );
    }
    if (!response.ok) {
      const parsed = ConnectorInternalErrorSchema.safeParse(
        await response.json().catch(() => null),
      );
      const code = parsed.success ? parsed.data.error.code : 'CORE_RESPONSE_INVALID';
      throw new CoreClientError(code, `core answered ${response.status}: ${code}`);
    }
    const parsed = ConnectorStatusResponseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new CoreClientError('CORE_RESPONSE_INVALID', 'core status response failed schema parse');
    }
    return parsed.data;
  }
}

function readRuntimeDescriptor(dataDir: string): RuntimeDescriptor {
  let raw: string;
  try {
    raw = readFileSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new CoreClientError(
        'CORE_RUNTIME_DESCRIPTOR_MISSING',
        'No running Sapilume core was found; start it with `sapilume serve` or `sapilume open`',
      );
    }
    throw new CoreClientError(
      'CORE_RUNTIME_DESCRIPTOR_UNREADABLE',
      `could not read the core runtime descriptor: ${(error as Error).message}`,
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new CoreClientError(
      'CORE_RUNTIME_DESCRIPTOR_INVALID',
      'The core runtime descriptor is malformed',
    );
  }
  const parsed = RuntimeDescriptorSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new CoreClientError(
      'CORE_RUNTIME_DESCRIPTOR_INVALID',
      'The core runtime descriptor is malformed',
    );
  }
  return parsed.data;
}
