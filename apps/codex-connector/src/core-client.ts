import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE,
  CONNECTOR_CONTRACT_VERSION,
  ConnectorInternalErrorSchema,
  ConnectorStatusResponseSchema,
  BootstrapHandshakeResponseSchema,
  ExchangePreflightResponseSchema,
  ConnectorAcceptanceSchema,
  ConnectorCognitionCommandResponseSchema,
  ConnectorCognitionCommandStatusResponseSchema,
  ContextDeliveryResponseSchema,
  SessionEndedResponseSchema,
  SessionEndWatchResponseSchema,
  type ConnectorCognitionCommandRequest,
  type ConnectorCognitionCommandResponse,
  type ConnectorCognitionCommandStatusRequest,
  type ConnectorCognitionCommandStatusResponse,
  type ContextDeliveryRequest,
  type ContextDeliveryResponse,
  type ContextReplayRequest,
  type SessionEndedRequest,
  type SessionEndedResponse,
  type SessionEndWatchRequest,
  type SessionEndWatchResponse,
  type BootstrapHandshakeRequest,
  type BootstrapHandshakeResponse,
  type ConnectorAcceptance,
  type ConnectorEventEnvelope,
  type ConnectorStatusResponse,
  type ExchangePreflightRequest,
  type ExchangePreflightResponse,
} from '@sapilume/contracts/connector-contract';
import {
  CoreLivenessPayloadSchema,
  CORE_LAUNCH_AGENT_LABEL,
  CORE_UNINSTALL_MARKER_FILENAME,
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
const MAX_CORE_RESPONSE_BYTES = 256 * 1024;

async function readBoundedJsonResponse(response: Response): Promise<unknown> {
  if (response.body === null) {
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      totalBytes += next.value.byteLength;
      if (totalBytes > MAX_CORE_RESPONSE_BYTES) {
        await reader.cancel();
        throw new CoreClientError(
          'CORE_RESPONSE_TOO_LARGE',
          `core response exceeded ${MAX_CORE_RESPONSE_BYTES} bytes`,
        );
      }
      chunks.push(next.value);
    }
  } catch (error) {
    if (error instanceof CoreClientError) {
      throw error;
    }
    throw new CoreClientError('CORE_RESPONSE_INVALID', 'core response body could not be read');
  }
  try {
    return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

async function verifyRuntimeIdentity(descriptor: RuntimeDescriptor): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${descriptor.port}/health/live`, {
      signal: AbortSignal.timeout(STATUS_REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new CoreClientError(
      'CORE_UNREACHABLE',
      'Sapilume core is not reachable; start it with `sapilume serve` or `sapilume open`',
    );
  }
  let body: unknown;
  try {
    body = await readBoundedJsonResponse(response);
  } catch {
    throw new CoreClientError(
      'CORE_RUNTIME_IDENTITY_MISMATCH',
      'The loopback listener does not match the active Sapilume runtime descriptor',
    );
  }
  const parsed = CoreLivenessPayloadSchema.safeParse(body);
  if (!response.ok || !parsed.success || parsed.data.runtimeId !== descriptor.runtimeId) {
    throw new CoreClientError(
      'CORE_RUNTIME_IDENTITY_MISMATCH',
      'The loopback listener does not match the active Sapilume runtime descriptor',
    );
  }
}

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
    // A crashed core leaves a stale descriptor. Never send a Keychain bearer
    // to a process that later reused its port without proving runtimeId first.
    await verifyRuntimeIdentity(descriptor);
    const credentialReader = options.credentialReader ?? readKeychainCredential;
    const credential = await credentialReader(
      CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE,
      descriptor.bootstrapCredentialAccount,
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

  async sessionEnded(request: SessionEndedRequest): Promise<SessionEndedResponse> {
    const response = await this.post('/internal/v1/bootstrap/session-ended', request, {
      kind: 'bootstrap',
    });
    const parsed = SessionEndedResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new CoreClientError(
        'CORE_RESPONSE_INVALID',
        'core SessionEnd response failed schema parse',
      );
    }
    return parsed.data;
  }

  /** Registers exact Codex host-exit evidence; Stop itself never ends a session. */
  async watchSessionEnd(request: SessionEndWatchRequest): Promise<SessionEndWatchResponse> {
    const response = await this.post('/internal/v1/bootstrap/session-end-watch', request, {
      kind: 'bootstrap',
    });
    const parsed = SessionEndWatchResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new CoreClientError(
        'CORE_RESPONSE_INVALID',
        'core session-end watch response failed schema parse',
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

  /** The bounded Context seam; Core owns the frozen rendering and explanation. */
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

  async contextReplay(
    request: ContextReplayRequest,
    bindingSecret: string,
  ): Promise<ContextDeliveryResponse> {
    const response = await this.post('/internal/v1/exchange/context/replay', request, {
      kind: 'binding',
      bindingSecret,
    });
    const parsed = ContextDeliveryResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new CoreClientError(
        'CORE_RESPONSE_INVALID',
        'core context replay response failed schema parse',
      );
    }
    return parsed.data;
  }

  /**
   * The explicit cognition command surface (v10): a content route that only
   * the Binding credential may call.
   */
  async cognitionCommand(
    request: ConnectorCognitionCommandRequest,
    bindingSecret: string,
  ): Promise<ConnectorCognitionCommandResponse> {
    const response = await this.post('/internal/v1/cognition/command', request, {
      kind: 'binding',
      bindingSecret,
    });
    const parsed = ConnectorCognitionCommandResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new CoreClientError(
        'CORE_RESPONSE_INVALID',
        'core cognition command response failed schema parse',
      );
    }
    return parsed.data;
  }

  /** The bounded status of one cognition operation (Binding credential only). */
  async cognitionCommandStatus(
    request: ConnectorCognitionCommandStatusRequest,
    bindingSecret: string,
  ): Promise<ConnectorCognitionCommandStatusResponse> {
    const response = await this.post('/internal/v1/cognition/status', request, {
      kind: 'binding',
      bindingSecret,
    });
    const parsed = ConnectorCognitionCommandStatusResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new CoreClientError(
        'CORE_RESPONSE_INVALID',
        'core cognition status response failed schema parse',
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
    const parsedBody = await readBoundedJsonResponse(response);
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
function runLaunchctl(args: string[]): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    execFile('launchctl', args, (error) => {
      if (error) {
        rejectRun(error);
        return;
      }
      resolveRun();
    });
  });
}

async function kickstartViaLaunchAgent(plistPath: string): Promise<boolean> {
  if (!existsSync(plistPath)) {
    return false;
  }
  const uid = process.getuid?.() ?? 501;
  const domain = `gui/${uid}`;
  try {
    await runLaunchctl(['kickstart', '-k', `${domain}/${CORE_LAUNCH_AGENT_LABEL}`]);
  } catch (kickstartError) {
    // Plist present but not loaded (e.g. after a bootout): load it instead.
    try {
      await runLaunchctl(['bootstrap', domain, plistPath]);
    } catch (bootstrapError) {
      throw new CoreClientError(
        'CORE_LAUNCH_AGENT_START_FAILED',
        `launchctl could neither kickstart nor bootstrap the managed core: kickstart: ${errorMessage(kickstartError)}; bootstrap: ${errorMessage(bootstrapError)}`,
      );
    }
  }
  return true;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One bounded core kickstart: when the core is unreachable, restart it once
 * through the installed LaunchAgent, wait for the fresh runtime descriptor,
 * and retry the operation exactly once. It never spawns an unmanaged core.
 * No infinite restart loops.
 */
export async function withCoreKickstart<T>(
  options: { dataDir: string; launchAgentPlistPath?: string | undefined },
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const kickstartable =
      error instanceof CoreClientError &&
      (error.code === 'CORE_UNREACHABLE' ||
        error.code === 'CORE_RUNTIME_DESCRIPTOR_MISSING' ||
        error.code === 'CORE_RUNTIME_IDENTITY_MISMATCH');
    if (!kickstartable) {
      throw error;
    }
  }

  const previousRuntimeId = (() => {
    try {
      return readRuntimeDescriptor(options.dataDir).runtimeId;
    } catch (error) {
      if (
        error instanceof CoreClientError &&
        error.code === 'CORE_RUNTIME_DESCRIPTOR_MISSING'
      ) {
        return undefined;
      }
      throw error;
    }
  })();

  if (existsSync(join(options.dataDir, CORE_UNINSTALL_MARKER_FILENAME))) {
    throw new CoreClientError(
      'CORE_UNINSTALL_IN_PROGRESS',
      'Sapilume uninstall owns core shutdown; the connector will not restart it',
    );
  }
  if (!(await kickstartViaLaunchAgent(options.launchAgentPlistPath ?? defaultLaunchAgentPlistPath()))) {
    throw new CoreClientError(
      'CORE_LAUNCH_AGENT_MISSING',
      'Sapilume core auto-start requires its installed LaunchAgent; run `sapilume repair`',
    );
  }

  const deadline = Date.now() + KICKSTART_WAIT_TIMEOUT_MS;
  let lastDescriptorError: CoreClientError | null = null;
  while (Date.now() < deadline) {
    await sleep(KICKSTART_POLL_INTERVAL_MS);
    try {
      const descriptor = readRuntimeDescriptor(options.dataDir);
      if (descriptor.runtimeId !== previousRuntimeId) {
        return await operation();
      }
    } catch (error) {
      if (error instanceof CoreClientError) {
        lastDescriptorError = error;
        continue;
      }
      throw error;
    }
  }
  if (
    lastDescriptorError !== null &&
    lastDescriptorError.code !== 'CORE_RUNTIME_DESCRIPTOR_MISSING'
  ) {
    throw lastDescriptorError;
  }
  throw new CoreClientError(
    'CORE_UNREACHABLE',
    'Sapilume core did not come up after one bounded kickstart',
  );
}
