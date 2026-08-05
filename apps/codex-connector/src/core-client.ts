import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE,
  CONNECTOR_CONTRACT_VERSION,
  ConnectorInternalErrorSchema,
  ConnectorStatusResponseSchema,
  BootstrapHandshakeResponseSchema,
  ExchangePreflightResponseSchema,
  ConnectorAcceptanceSchema,
  ContextDeliveryResponseSchema,
  type ContextDeliveryRequest,
  type ContextDeliveryResponse,
  type BootstrapHandshakeRequest,
  type BootstrapHandshakeResponse,
  type ConnectorAcceptance,
  type ConnectorEventEnvelope,
  type ConnectorStatusResponse,
  type ExchangePreflightRequest,
  type ExchangePreflightResponse,
} from '@sapilume/contracts/connector-contract';
import {
  CORE_LAUNCH_AGENT_LABEL,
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

export function readKeychainCredential(service: string, account: string): Promise<string | null> {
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
    const credentialReader = options.credentialReader ?? readKeychainCredential;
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
    const response = await this.get('/internal/v1/bootstrap/status');
    const parsed = ConnectorStatusResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new CoreClientError('CORE_RESPONSE_INVALID', 'core status response failed schema parse');
    }
    return parsed.data;
  }

  /** Content-free SessionStart handshake over the bootstrap channel. */
  async bootstrapHandshake(request: BootstrapHandshakeRequest): Promise<BootstrapHandshakeResponse> {
    const response = await this.post('/internal/v1/bootstrap/handshake', request, {
      kind: 'bootstrap',
    });
    const parsed = BootstrapHandshakeResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new CoreClientError(
        'CORE_RESPONSE_INVALID',
        'core handshake response failed schema parse',
      );
    }
    return parsed.data;
  }

  /** Durable acceptance of one content event (sent only after preflight eligibility). */
  async exchangeEvent(
    envelope: ConnectorEventEnvelope,
    bindingSecret: string,
  ): Promise<ConnectorAcceptance> {
    const response = await this.post('/internal/v1/exchange/events', envelope, {
      kind: 'binding',
      bindingSecret,
    });
    const parsed = ConnectorAcceptanceSchema.safeParse(response);
    if (!parsed.success) {
      throw new CoreClientError(
        'CORE_RESPONSE_INVALID',
        'core event acceptance response failed schema parse',
      );
    }
    return parsed.data;
  }

  /** The bounded context seam: F0 always answers with an empty pack. */
  async contextDelivery(
    request: ContextDeliveryRequest,
    bindingSecret: string,
  ): Promise<ContextDeliveryResponse> {
    const response = await this.post('/internal/v1/exchange/context', request, {
      kind: 'binding',
      bindingSecret,
    });
    const parsed = ContextDeliveryResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new CoreClientError(
        'CORE_RESPONSE_INVALID',
        'core context delivery response failed schema parse',
      );
    }
    return parsed.data;
  }

  /** The content-free default-deny boundary on the exchange channel. */
  async exchangePreflight(
    request: ExchangePreflightRequest,
    bindingSecret: string,
  ): Promise<ExchangePreflightResponse> {
    const response = await this.post('/internal/v1/exchange/preflight', request, {
      kind: 'binding',
      bindingSecret,
    });
    const parsed = ExchangePreflightResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new CoreClientError(
        'CORE_RESPONSE_INVALID',
        'core preflight response failed schema parse',
      );
    }
    return parsed.data;
  }

  private async get(path: string): Promise<unknown> {
    return this.request(path, { method: 'GET' }, { kind: 'bootstrap' });
  }

  private async post(
    path: string,
    body: unknown,
    auth: { kind: 'bootstrap' } | { kind: 'binding'; bindingSecret: string },
  ): Promise<unknown> {
    return this.request(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      auth,
    );
  }

  private async request(
    path: string,
    init: RequestInit,
    auth: { kind: 'bootstrap' } | { kind: 'binding'; bindingSecret: string },
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${this.port}${path}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          ...(auth.kind === 'bootstrap'
            ? { 'x-sapilume-connector-bootstrap': this.credential }
            : { 'x-sapilume-agent-binding': auth.bindingSecret }),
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
    const parsedBody: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const parsedError = ConnectorInternalErrorSchema.safeParse(parsedBody);
      const code = parsedError.success ? parsedError.data.error.code : 'CORE_RESPONSE_INVALID';
      throw new CoreClientError(code, `core answered ${response.status}: ${code}`);
    }
    return parsedBody;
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

const KICKSTART_WAIT_TIMEOUT_MS = 6000;
const KICKSTART_POLL_INTERVAL_MS = 200;

/** Absolute path of the built core entry, resolved from this package layout. */
export function defaultCoreMainPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, '..', '..', 'core', 'dist', 'main.js');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function defaultLaunchAgentPlistPath(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${CORE_LAUNCH_AGENT_LABEL}.plist`);
}

/**
 * Restarts the installed LaunchAgent instead of spawning an unmanaged core:
 * a detached `serve` process would fight launchd for the instance lock, and
 * whichever loses crash-loops while repair/uninstall report a foreign core.
 */
function kickstartViaLaunchAgent(plistPath: string): boolean {
  if (!existsSync(plistPath)) {
    return false;
  }
  const uid = process.getuid?.() ?? 501;
  const domain = `gui/${uid}`;
  execFile('launchctl', ['kickstart', '-k', `${domain}/${CORE_LAUNCH_AGENT_LABEL}`], (error) => {
    if (error) {
      // Plist present but not loaded (e.g. after a bootout): load it instead.
      execFile('launchctl', ['bootstrap', domain, plistPath], () => undefined);
    }
  });
  return true;
}

/**
 * One bounded core kickstart: when the core is unreachable, restart it once
 * (through the LaunchAgent when installed, a detached spawn otherwise), wait
 * for the fresh runtime descriptor and retry the operation exactly once.
 * No infinite restart loops.
 */
export async function withCoreKickstart<T>(
  options: { dataDir: string; coreMainPath?: string; launchAgentPlistPath?: string | undefined },
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const kickstartable =
      error instanceof CoreClientError &&
      (error.code === 'CORE_UNREACHABLE' || error.code === 'CORE_RUNTIME_DESCRIPTOR_MISSING');
    if (!kickstartable) {
      throw error;
    }
  }

  const previousRuntimeId = (() => {
    try {
      return RuntimeDescriptorSchema.parse(
        JSON.parse(readFileSync(join(options.dataDir, RUNTIME_DESCRIPTOR_FILENAME), 'utf8')),
      ).runtimeId;
    } catch {
      return undefined;
    }
  })();

  if (!kickstartViaLaunchAgent(options.launchAgentPlistPath ?? defaultLaunchAgentPlistPath())) {
    const coreMainPath = options.coreMainPath ?? defaultCoreMainPath();
    const child = spawn(process.execPath, [coreMainPath, 'serve', '--data-dir', options.dataDir, '--no-open'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  }

  const deadline = Date.now() + KICKSTART_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(KICKSTART_POLL_INTERVAL_MS);
    try {
      const descriptor = RuntimeDescriptorSchema.parse(
        JSON.parse(readFileSync(join(options.dataDir, RUNTIME_DESCRIPTOR_FILENAME), 'utf8')),
      );
      if (descriptor.runtimeId !== previousRuntimeId) {
        return await operation();
      }
    } catch {
      // runtime descriptor not (re)published yet; keep waiting within the bound
    }
  }
  throw new CoreClientError(
    'CORE_UNREACHABLE',
    'Sapilume core did not come up after one bounded kickstart',
  );
}
