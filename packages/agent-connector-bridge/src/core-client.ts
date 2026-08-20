import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE,
  AgentConnectorAcceptanceSchema,
  AgentConnectorBootstrapResponseSchema,
  AgentConnectorContextDeliveryResponseSchema,
  AgentConnectorPreflightResponseSchema,
  AgentConnectorSessionEndedResponseSchema,
  AgentConnectorStatusResponseSchema,
  type AgentConnectorAcceptance,
  type AgentConnectorBootstrapRequest,
  type AgentConnectorBootstrapResponse,
  type AgentConnectorContextDeliveryRequest,
  type AgentConnectorContextDeliveryResponse,
  type AgentConnectorContextReplayRequest,
  type AgentConnectorEventEnvelope,
  type AgentConnectorPreflightRequest,
  type AgentConnectorPreflightResponse,
  type AgentConnectorSessionEndedRequest,
  type AgentConnectorSessionEndedResponse,
  type AgentConnectorStatusResponse,
} from '@sapilume/contracts/agent-connector-contract';
import {
  CORE_UNINSTALL_MARKER_FILENAME,
  CoreLivenessPayloadSchema,
  RUNTIME_DESCRIPTOR_FILENAME,
  RuntimeDescriptorSchema,
  type RuntimeDescriptor,
} from '@sapilume/contracts/runtime-descriptor';
import {
  defaultMacosCoreServiceLocation,
  MacosCoreService,
  ProcessLaunchctlRunner,
} from './macos-core-service.js';
import {
  defaultWindowsCoreServiceLocation,
  WindowsCoreService,
} from './windows-core-service.js';
import { WindowsCredentialManager } from './windows-desktop.js';
import {
  assertNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
} from './safe-files.js';

export class CoreClientError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'CoreClientError';
  }
}

/** The bridge's secure-store seam; concrete platform adapters provide it. */
export type CredentialReader = (service: string, account: string) => Promise<string | null>;

const STATUS_REQUEST_TIMEOUT_MS = 2_000;
const MAX_CORE_RESPONSE_BYTES = 256 * 1024;

async function readBoundedJsonResponse(response: Response): Promise<unknown> {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      totalBytes += next.value.byteLength;
      if (totalBytes > MAX_CORE_RESPONSE_BYTES) {
        await reader.cancel();
        throw new CoreClientError('CORE_RESPONSE_TOO_LARGE', 'core response exceeded byte limit');
      }
      chunks.push(next.value);
    }
  } catch (error) {
    if (error instanceof CoreClientError) throw error;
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
    throw new CoreClientError('CORE_UNREACHABLE', 'Sapilume core is not reachable');
  }
  const parsed = CoreLivenessPayloadSchema.safeParse(await readBoundedJsonResponse(response));
  if (!response.ok || !parsed.success || parsed.data.runtimeId !== descriptor.runtimeId) {
    throw new CoreClientError(
      'CORE_RUNTIME_IDENTITY_MISMATCH',
      'The loopback listener does not match the active Sapilume runtime descriptor',
    );
  }
}

/** macOS default only; Windows bridges provide a Credential Manager reader. */
export function readMacosKeychainCredential(service: string, account: string): Promise<string | null> {
  return new Promise((resolveRead, rejectRead) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      { timeout: 5_000 },
      (error, stdout) => {
        if (error) {
          const code = (error as { code?: string | number }).code;
          const message = String(error.message);
          if (code === 44 || /could not be found/i.test(message)) {
            resolveRead(null);
            return;
          }
          rejectRead(new CoreClientError(
            'CONNECTOR_BOOTSTRAP_CREDENTIAL_UNREADABLE',
            `could not read the InstallationBootstrapCredential: ${message}`,
          ));
          return;
        }
        resolveRead(stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout);
      },
    );
  });
}

/** Reads through the shared native Credential Manager owner, never a shell wrapper. */
export async function readWindowsCredentialManagerCredential(
  service: string,
  account: string,
  credentials: Pick<WindowsCredentialManager, 'read'> = new WindowsCredentialManager(),
): Promise<string | null> {
  try {
    return credentials.read(service, account);
  } catch (error) {
    if (error instanceof CoreClientError) throw error;
    throw new CoreClientError(
      'CONNECTOR_BOOTSTRAP_CREDENTIAL_UNREADABLE',
      `could not read the InstallationBootstrapCredential from Credential Manager: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The concrete bridge read path is native on both supported desktop platforms. */
export function defaultCredentialReader(): CredentialReader {
  return process.platform === 'win32'
    ? readWindowsCredentialManagerCredential
    : readMacosKeychainCredential;
}

export function defaultConnectorDataDir(options: {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly localAppData?: string | undefined;
} = {}): string {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  if (platform === 'win32') {
    const base = options.localAppData ?? process.env['LOCALAPPDATA'] ?? win32.join(homeDir, 'AppData', 'Local');
    return win32.join(base, 'Sapilume', 'control', 'runtime');
  }
  return join(homeDir, 'Library', 'Application Support', 'Sapilume', 'control', 'runtime');
}

/** Stateless vNext client shared by concrete Agent hook/process bridges. */
export class AgentConnectorCoreClient {
  private constructor(private readonly port: number, private readonly credential: string) {}

  static async connect(options: {
    dataDir?: string | undefined;
    credentialReader: CredentialReader;
  }): Promise<AgentConnectorCoreClient> {
    const dataDir = options.dataDir ?? defaultConnectorDataDir();
    const descriptor = readConnectorRuntimeDescriptor(dataDir);
    await verifyRuntimeIdentity(descriptor);
    const credential = await options.credentialReader(
      CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE,
      descriptor.bootstrapCredentialAccount,
    );
    if (credential === null || credential.length < 32) {
      throw new CoreClientError(
        'CONNECTOR_BOOTSTRAP_CREDENTIAL_MISSING',
        'The InstallationBootstrapCredential is missing; start Sapilume core once to recreate it',
      );
    }
    return new AgentConnectorCoreClient(descriptor.port, credential);
  }

  async status(agentType: string): Promise<AgentConnectorStatusResponse> {
    const response = await this.get(`/internal/v2/connector/status/${encodeURIComponent(agentType)}`);
    return parseResponse(AgentConnectorStatusResponseSchema, response, 'core status response failed schema parse');
  }

  async bootstrap(request: AgentConnectorBootstrapRequest): Promise<AgentConnectorBootstrapResponse> {
    const response = await this.post('/internal/v2/connector/bootstrap', request, { kind: 'bootstrap' });
    return parseResponse(AgentConnectorBootstrapResponseSchema, response, 'core bootstrap response failed schema parse');
  }

  async sessionEnded(request: AgentConnectorSessionEndedRequest): Promise<AgentConnectorSessionEndedResponse> {
    const response = await this.post('/internal/v2/connector/session-ended', request, { kind: 'bootstrap' });
    return parseResponse(AgentConnectorSessionEndedResponseSchema, response, 'core session end response failed schema parse');
  }

  async preflight(
    request: AgentConnectorPreflightRequest,
    bindingSecret: string,
  ): Promise<AgentConnectorPreflightResponse> {
    const response = await this.post('/internal/v2/connector/preflight', request, {
      kind: 'binding', bindingSecret,
    });
    return parseResponse(AgentConnectorPreflightResponseSchema, response, 'core preflight response failed schema parse');
  }

  async event(
    envelope: AgentConnectorEventEnvelope,
    bindingSecret: string,
  ): Promise<AgentConnectorAcceptance> {
    const response = await this.post('/internal/v2/connector/events', envelope, {
      kind: 'binding', bindingSecret,
    });
    return parseResponse(AgentConnectorAcceptanceSchema, response, 'core event response failed schema parse');
  }

  async deliverContext(
    request: AgentConnectorContextDeliveryRequest,
    bindingSecret: string,
  ): Promise<AgentConnectorContextDeliveryResponse> {
    const response = await this.post('/internal/v2/connector/context', request, {
      kind: 'binding', bindingSecret,
    });
    return parseResponse(
      AgentConnectorContextDeliveryResponseSchema,
      response,
      'core Context response failed schema parse',
    );
  }

  async replayContext(
    request: AgentConnectorContextReplayRequest,
    bindingSecret: string,
  ): Promise<AgentConnectorContextDeliveryResponse> {
    const response = await this.post('/internal/v2/connector/context/replay', request, {
      kind: 'binding', bindingSecret,
    });
    return parseResponse(
      AgentConnectorContextDeliveryResponseSchema,
      response,
      'core Context replay response failed schema parse',
    );
  }

  /**
   * Adapter-private operations share only runtime discovery, loopback
   * identity verification and credential transport. Their schema/version is
   * owned by the concrete adapter, never by the common Agent wire.
   */
  async extensionPost(
    path: string,
    body: unknown,
    auth: { kind: 'bootstrap' } | { kind: 'binding'; bindingSecret: string },
    extensionHeader: { name: string; version: number },
  ): Promise<unknown> {
    return this.request(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      auth,
      { [extensionHeader.name]: String(extensionHeader.version) },
    );
  }

  private get(path: string): Promise<unknown> {
    return this.request(path, { method: 'GET' }, { kind: 'bootstrap' });
  }

  private post(
    path: string,
    body: unknown,
    auth: { kind: 'bootstrap' } | { kind: 'binding'; bindingSecret: string },
  ): Promise<unknown> {
    return this.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, auth);
  }

  private async request(
    path: string,
    init: RequestInit,
    auth: { kind: 'bootstrap' } | { kind: 'binding'; bindingSecret: string },
    additionalHeaders: Record<string, string> = {
      'x-sapilume-contract-version': String(AGENT_CONNECTOR_CONTRACT_VERSION),
    },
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
          ...additionalHeaders,
        },
        signal: AbortSignal.timeout(STATUS_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new CoreClientError('CORE_UNREACHABLE', 'Sapilume core is not reachable');
    }
    const body = await readBoundedJsonResponse(response);
    if (!response.ok) {
      const candidate = body as { error?: { code?: unknown } } | null;
      const code = typeof candidate?.error?.code === 'string'
        ? candidate.error.code
        : 'CORE_RESPONSE_INVALID';
      throw new CoreClientError(code, `core answered ${response.status}: ${code}`);
    }
    return body;
  }
}

function parseResponse<T>(schema: {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CoreClientError('CORE_RESPONSE_INVALID', message);
  return parsed.data;
}

/** Reads the sole E-era runtime projection from the lifecycle control root's runtime directory. */
export function readConnectorRuntimeDescriptor(runtimeRoot: string): RuntimeDescriptor {
  let raw: string;
  try {
    assertNonSymlinkDirectory(runtimeRoot);
    raw = readUtf8RegularFileNoFollow(
      join(runtimeRoot, RUNTIME_DESCRIPTOR_FILENAME),
      MAX_CORE_RESPONSE_BYTES,
    ).content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new CoreClientError('CORE_RUNTIME_DESCRIPTOR_MISSING', 'No running Sapilume core was found');
    }
    throw new CoreClientError('CORE_RUNTIME_DESCRIPTOR_UNREADABLE', `could not read runtime descriptor: ${(error as Error).message}`);
  }
  try {
    const parsed = RuntimeDescriptorSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Fall through to the single stable error below.
  }
  throw new CoreClientError('CORE_RUNTIME_DESCRIPTOR_INVALID', 'The core runtime descriptor is malformed');
}

const KICKSTART_WAIT_TIMEOUT_MS = 6_000;
const KICKSTART_POLL_INTERVAL_MS = 200;

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

const MACOS_CORE_SERVICE_WAKE_TIMEOUT_MS = 6_000;

function macosCoreService(definitionPath?: string): MacosCoreService {
  const defaultLocation = defaultMacosCoreServiceLocation();
  return new MacosCoreService(
    definitionPath === undefined ? defaultLocation : { ...defaultLocation, definitionPath },
    new ProcessLaunchctlRunner(MACOS_CORE_SERVICE_WAKE_TIMEOUT_MS),
  );
}

function windowsCoreService(definitionPath?: string): WindowsCoreService {
  const defaultLocation = defaultWindowsCoreServiceLocation();
  return new WindowsCoreService(
    definitionPath === undefined ? defaultLocation : { ...defaultLocation, definitionRef: definitionPath },
  );
}

interface ExistingCoreServiceActivator {
  activateExisting(): Promise<boolean>;
}

async function withExistingCoreActivation<T>(
  options: { dataDir: string; coreServiceDefinitionPath?: string | undefined },
  operation: () => Promise<T>,
  service: ExistingCoreServiceActivator,
  unavailableCode: string,
  unavailableMessage: string,
  startFailureCode: string,
  serviceDescription: string,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof CoreClientError) || ![
      'CORE_UNREACHABLE',
      'CORE_RUNTIME_DESCRIPTOR_MISSING',
      'CORE_RUNTIME_IDENTITY_MISMATCH',
    ].includes(error.code)) throw error;
  }
  const previousRuntimeId = (() => {
    try { return readConnectorRuntimeDescriptor(options.dataDir).runtimeId; }
    catch (error) {
      if (error instanceof CoreClientError && error.code === 'CORE_RUNTIME_DESCRIPTOR_MISSING') return undefined;
      throw error;
    }
  })();
  if (existsSync(join(options.dataDir, CORE_UNINSTALL_MARKER_FILENAME))) {
    throw new CoreClientError('CORE_UNINSTALL_IN_PROGRESS', 'Sapilume uninstall owns core shutdown');
  }
  try {
    if (!(await service.activateExisting())) {
      throw new CoreClientError(unavailableCode, unavailableMessage);
    }
  } catch (error) {
    if (error instanceof CoreClientError) throw error;
    throw new CoreClientError(
      startFailureCode,
      `the managed Core ${serviceDescription} could not start: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const deadline = Date.now() + KICKSTART_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(KICKSTART_POLL_INTERVAL_MS);
    try {
      if (readConnectorRuntimeDescriptor(options.dataDir).runtimeId !== previousRuntimeId) return await operation();
    } catch (error) {
      if (!(error instanceof CoreClientError)) throw error;
    }
  }
  throw new CoreClientError('CORE_UNREACHABLE', 'Sapilume core did not come up after one bounded service activation');
}

/**
 * A macOS bridge may restart the already-managed Core exactly once. Windows
 * supplies its own lifecycle controller instead of emulating launchd.
 */
export async function withMacosCoreKickstart<T>(
  options: { dataDir: string; coreServiceDefinitionPath?: string | undefined },
  operation: () => Promise<T>,
): Promise<T> {
  return withExistingCoreActivation(
    options,
    operation,
    macosCoreService(options.coreServiceDefinitionPath),
    'CORE_LAUNCH_AGENT_MISSING',
    'Sapilume core auto-start requires its installed Core service',
    'CORE_LAUNCH_AGENT_START_FAILED',
    'LaunchAgent',
  );
}

/** Windows activates only the already-registered per-user Task Scheduler task. */
export function withWindowsCoreStart<T>(
  options: { dataDir: string; coreServiceDefinitionPath?: string | undefined },
  operation: () => Promise<T>,
  service: ExistingCoreServiceActivator = windowsCoreService(options.coreServiceDefinitionPath),
): Promise<T> {
  return withExistingCoreActivation(
    options,
    operation,
    service,
    'CORE_WINDOWS_TASK_MISSING',
    'Sapilume core auto-start requires its installed Windows Core task',
    'CORE_WINDOWS_TASK_START_FAILED',
    'Task Scheduler task',
  );
}

/**
 * Desktop bridges activate only their host's already-managed Core service
 * once; they never create a service or route one host through another's API.
 */
export function withDesktopCoreAvailability<T>(
  options: { dataDir: string; coreServiceDefinitionPath?: string | undefined },
  operation: () => Promise<T>,
): Promise<T> {
  return process.platform === 'darwin'
    ? withMacosCoreKickstart(options, operation)
    : process.platform === 'win32'
      ? withWindowsCoreStart(options, operation)
      : operation();
}
