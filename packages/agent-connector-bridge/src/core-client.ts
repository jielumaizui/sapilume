import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AGENT_CONNECTOR_WIRE_MAX_BYTES,
  AgentConnectorCapabilityResponseSchema,
  type AgentConnectorCapabilityRequest,
  type AgentConnectorCapabilityResponse,
  type AgentConnectorAcceptance,
  AgentConnectorAcceptanceSchema,
  type AgentConnectorBootstrapRequest,
  type AgentConnectorBootstrapResponse,
  AgentConnectorBootstrapResponseSchema,
  type AgentConnectorContextDeliveryRequest,
  type AgentConnectorContextDeliveryResponse,
  AgentConnectorContextDeliveryResponseSchema,
  type AgentConnectorContextHandoffRequest,
  type AgentConnectorContextHandoffResponse,
  AgentConnectorContextHandoffResponseSchema,
  type AgentConnectorContextReplayRequest,
  type AgentConnectorEventEnvelope,
  type AgentConnectorPreflightRequest,
  type AgentConnectorPreflightResponse,
  AgentConnectorPreflightResponseSchema,
  type AgentConnectorRunBoundaryRequest,
  type AgentConnectorRunBoundaryResponse,
  AgentConnectorRunBoundaryResponseSchema,
  type AgentConnectorRunContextRequest,
  type AgentConnectorRunContextResponse,
  AgentConnectorRunContextResponseSchema,
  type AgentConnectorSessionEndedRequest,
  type AgentConnectorSessionEndedResponse,
  AgentConnectorSessionEndedResponseSchema,
  type AgentConnectorStatusResponse,
  AgentConnectorStatusResponseSchema,
  CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE,
} from '@sapilume/contracts/agent-connector-contract';
import {
  CORE_UNINSTALL_MARKER_FILENAME,
  CoreLivenessPayloadSchema,
  RUNTIME_DESCRIPTOR_FILENAME,
  type RuntimeDescriptor,
  RuntimeDescriptorSchema,
} from '@sapilume/contracts/runtime-descriptor';
import { defaultMacosCoreServiceLocation, MacosCoreService, ProcessLaunchctlRunner } from './macos-core-service.js';
import { MacosKeychain } from './macos-keychain.js';
import { assertNonSymlinkDirectory, readUtf8RegularFileNoFollow } from './safe-files.js';
import { defaultWindowsCoreServiceLocation, WindowsCoreService } from './windows-core-service.js';
import { WindowsCredentialManager } from './windows-desktop.js';
import { requestOnWindowsLoopbackSocket } from './windows-loopback-connection.js';

export class CoreClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CoreClientError';
  }
}

function observationId(kind: string, parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of [kind, ...parts]) {
    const bytes = Buffer.from(part, 'utf8');
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.byteLength);
    hash.update(length).update(bytes);
  }
  return `${kind.toLowerCase()}:${hash.digest('hex')}`;
}

export function runBoundaryEventId(
  boundary: 'START' | 'TERMINAL' | 'CONTINUATION_REQUESTED' | 'UNKNOWN',
  nativeSessionId: string,
  nativeTurnId: string,
): string {
  return observationId(`RUN_${boundary}`, [nativeSessionId, nativeTurnId]);
}

export function contextHandoffReportId(exposureId: string, handoff: 'REPORTED' | 'FAILED'): string {
  return observationId(`CONTEXT_HANDOFF_${handoff}`, [exposureId]);
}

/** Turns a Core-observed plugin identity conflict into a content-free bridge failure. */
export function requireConnectorInstallationIdentity(response: AgentConnectorBootstrapResponse): void {
  if (response.outcome !== 'REBIND_REQUIRED') return;
  throw new CoreClientError(response.reasonCode ?? 'BINDING_CONFLICT', 'The connector installation identity no longer matches Core observation');
}

/** The bridge's secure-store seam; concrete platform adapters provide it. */
export type CredentialReader = (service: string, account: string) => Promise<string | null>;

const STATUS_REQUEST_TIMEOUT_MS = 2_000;
const MAX_CORE_RESPONSE_BYTES = 256 * 1024;

async function readBoundedJsonResponse(response: Response, maxBytes = MAX_CORE_RESPONSE_BYTES): Promise<unknown> {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      totalBytes += next.value.byteLength;
      if (totalBytes > maxBytes) {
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

async function verifyRuntimeIdentity(descriptor: RuntimeDescriptor, platform: NodeJS.Platform = process.platform): Promise<void> {
  // Windows uses the node:http loopback transport (see windowsLoopbackJson);
  // the POSIX fetch path below is unchanged.
  if (platform === 'win32') {
    const win32Response = await windowsLoopbackJson({ port: descriptor.port, method: 'GET', path: '/health/live', headers: {} });
    const win32Parsed = CoreLivenessPayloadSchema.safeParse(win32Response.body);
    if (!win32Response.ok || !win32Parsed.success || win32Parsed.data.runtimeId !== descriptor.runtimeId) {
      throw new CoreClientError('CORE_RUNTIME_IDENTITY_MISMATCH', 'The loopback listener does not match the active Sapilume runtime descriptor');
    }
    return;
  }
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
    throw new CoreClientError('CORE_RUNTIME_IDENTITY_MISMATCH', 'The loopback listener does not match the active Sapilume runtime descriptor');
  }
}

interface WindowsLoopbackResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body: unknown;
}

interface WindowsLoopbackRequest {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body?: string | undefined;
}

/** One health-verified connection owns one sensitive Windows request. */
export async function windowsVerifiedLoopbackJson(input: {
  readonly port: number;
  readonly runtimeId: string;
  readonly timeoutMs?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
  readonly prepare: () => Promise<Omit<WindowsLoopbackRequest, 'port'>>;
}): Promise<WindowsLoopbackResponse> {
  const timeoutMs = input.timeoutMs ?? STATUS_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const socket = createConnection({ host: '127.0.0.1', port: input.port });
  // Keep errors observed while asynchronous credential preparation owns the gap
  // between responses; no replacement connection is ever opened.
  socket.on('error', () => socket.destroy());
  const closed = new Promise<void>((resolveClose) => socket.once('close', () => resolveClose()));
  const request = (value: Omit<WindowsLoopbackRequest, 'port'>) =>
    requestOnWindowsLoopbackSocket({
      ...value,
      socket,
      port: input.port,
      signal: controller.signal,
      maxResponseBytes: input.maxResponseBytes ?? MAX_CORE_RESPONSE_BYTES,
      error: (code, message) => new CoreClientError(code, message),
    });
  let rejectDeadline!: (error: unknown) => void;
  const expired = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  const deadline = setTimeout(() => {
    controller.abort();
    rejectDeadline(new CoreClientError('CORE_UNREACHABLE', 'Sapilume core request deadline exceeded'));
  }, timeoutMs);
  const failures: unknown[] = [];
  let result: WindowsLoopbackResponse | undefined;
  try {
    result = await Promise.race([
      expired,
      (async () => {
        const health = await request({
          method: 'GET',
          path: '/health/live',
          headers: {},
        });
        const parsed = CoreLivenessPayloadSchema.safeParse(health.body);
        if (!health.ok || !parsed.success || parsed.data.runtimeId !== input.runtimeId || health.closesConnection || socket.destroyed) {
          throw new CoreClientError('CORE_RUNTIME_IDENTITY_MISMATCH', 'The loopback listener does not match the active Sapilume runtime descriptor');
        }
        const prepared = await input.prepare();
        if (controller.signal.aborted || socket.destroyed) throw new CoreClientError('CORE_UNREACHABLE', 'The verified loopback connection closed');
        return request(prepared);
      })(),
    ]);
  } catch (error) {
    failures.push(error);
  } finally {
    clearTimeout(deadline);
    controller.abort();
    socket.destroy();
    if (closed !== undefined) {
      let closeDeadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          closed,
          new Promise<never>((_resolve, reject) => {
            closeDeadline = setTimeout(() => reject(new CoreClientError('CORE_CONNECTION_CLOSE_UNCONFIRMED', 'The loopback connection did not close')), 1_000);
          }),
        ]);
      } catch (error) {
        failures.push(error);
      } finally {
        clearTimeout(closeDeadline);
      }
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Windows loopback request and connection cleanup failed');
  return result!;
}

/**
 * Windows loopback transport for the connector↔Core protocol. The pinned
 * Node 24 toolchain's bundled fetch pays a ~12ms per-request scheduling stall
 * on Windows (an llhttp/undici interaction introduced by the Node 24.17
 * security train; node:http and raw sockets are unaffected). The vNext
 * connector protocol is deliberately chatty — health, bootstrap and preflight
 * per native turn — so that stall breaks the bounded Windows turn tests while
 * the production semantics stay correct. This transport issues the exact same
 * HTTP requests through node:http with the same timeout, byte bound and error
 * contract. This unauthenticated liveness read carries no sensitive data.
 * Sensitive exchanges above own the actual socket so native Bun hosts cannot
 * bypass connection identity by ignoring node:http Agent.createConnection.
 */
function windowsLoopbackJson(
  input: WindowsLoopbackRequest & {
    readonly maxResponseBytes?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly timeoutMs?: number | undefined;
  },
): Promise<WindowsLoopbackResponse> {
  return new Promise((resolveRequest, rejectRequest) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      action();
    };
    // The fetch contract is a TOTAL deadline (AbortSignal.timeout), not a
    // socket idle timeout: a trickling loopback peer must not live past it.
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port: input.port,
        path: input.path,
        method: input.method,
        headers: input.headers,
        agent: false,
        signal: input.signal,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        response.on('data', (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > (input.maxResponseBytes ?? MAX_CORE_RESPONSE_BYTES)) {
            settle(() => rejectRequest(new CoreClientError('CORE_RESPONSE_TOO_LARGE', 'core response exceeded byte limit')));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', () => settle(() => rejectRequest(new CoreClientError('CORE_RESPONSE_INVALID', 'core response body could not be read'))));
        response.on('end', () => {
          let body: unknown;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
          } catch {
            body = null;
          }
          const status = response.statusCode ?? 0;
          settle(() => resolveRequest({ ok: status >= 200 && status < 300, status, body }));
        });
      },
    );
    deadline = setTimeout(() => {
      request.destroy(new Error('windows loopback request timed out'));
    }, input.timeoutMs ?? STATUS_REQUEST_TIMEOUT_MS);
    request.on('error', (error) => {
      if (error instanceof CoreClientError) {
        settle(() => rejectRequest(error));
        return;
      }
      settle(() => rejectRequest(new CoreClientError('CORE_UNREACHABLE', 'Sapilume core is not reachable')));
    });
    request.end(input.body);
  });
}

/** Reads through the shared native Security.framework owner, never a shell process. */
export async function readMacosKeychainCredential(
  service: string,
  account: string,
  credentials: Pick<MacosKeychain, 'read'> = new MacosKeychain(),
): Promise<string | null> {
  try {
    return credentials.read(service, account);
  } catch (error) {
    if (error instanceof CoreClientError) throw error;
    throw new CoreClientError(
      'CONNECTOR_BOOTSTRAP_CREDENTIAL_UNREADABLE',
      `could not read the InstallationBootstrapCredential from Keychain: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function macosRealKeychainPath(environment: NodeJS.ProcessEnv = process.env): string | null {
  const enabled = environment['SAPILUME_MACOS_REAL_TESTS'];
  const root = environment['SAPILUME_MACOS_REAL_TEMP_ROOT'];
  const path = environment['SAPILUME_MACOS_REAL_KEYCHAIN'];
  if (enabled === undefined && root === undefined && path === undefined) return null;
  if (
    enabled !== '1' ||
    root === undefined ||
    path === undefined ||
    !posix.isAbsolute(root) ||
    posix.normalize(root) !== root ||
    !/^sapilume-macos-real-[a-z0-9][a-z0-9-]{7,63}$/u.test(posix.basename(root)) ||
    path !== posix.join(root, 'isolated-test.keychain-db')
  ) {
    throw new CoreClientError('MACOS_REAL_KEYCHAIN_SCOPE_INVALID', 'isolated macOS-real Keychain scope is invalid');
  }
  return path;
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
export function defaultCredentialReader(platform: NodeJS.Platform = process.platform, environment: NodeJS.ProcessEnv = process.env): CredentialReader {
  if (platform === 'win32') return readWindowsCredentialManagerCredential;
  const path = macosRealKeychainPath(environment);
  return path === null ? readMacosKeychainCredential : (service, account) => readMacosKeychainCredential(service, account, new MacosKeychain(path));
}

export function defaultConnectorDataDir(
  options: { readonly platform?: NodeJS.Platform; readonly homeDir?: string; readonly localAppData?: string | undefined } = {},
): string {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  if (platform === 'win32') {
    // An explicit homeDir is the caller-owned root and wins over the ambient
    // LOCALAPPDATA; the environment is consulted only for the default call.
    const base = options.localAppData ?? (options.homeDir === undefined ? process.env['LOCALAPPDATA'] : undefined) ?? win32.join(homeDir, 'AppData', 'Local');
    return win32.join(base, 'Sapilume', 'control', 'runtime');
  }
  return posix.join(homeDir, 'Library', 'Application Support', 'Sapilume', 'control', 'runtime');
}

/** Stateless vNext client shared by concrete Agent hook/process bridges. */
export class AgentConnectorCoreClient {
  private constructor(
    private readonly port: number,
    private readonly credential: string,
    private readonly runtimeId: string,
    private readonly platform: NodeJS.Platform,
  ) {}

  static async connect(options: {
    dataDir?: string | undefined;
    credentialReader: CredentialReader;
    platform?: NodeJS.Platform | undefined;
  }): Promise<AgentConnectorCoreClient> {
    const platform = options.platform ?? process.platform;
    const dataDir = options.dataDir ?? defaultConnectorDataDir({ platform });
    const descriptor = readConnectorRuntimeDescriptor(dataDir);
    await verifyRuntimeIdentity(descriptor, platform);
    const credential = await options.credentialReader(CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE, descriptor.bootstrapCredentialAccount);
    if (credential === null || credential.length < 32) {
      throw new CoreClientError(
        'CONNECTOR_BOOTSTRAP_CREDENTIAL_MISSING',
        'The InstallationBootstrapCredential is missing; start Sapilume core once to recreate it',
      );
    }
    return new AgentConnectorCoreClient(descriptor.port, credential, descriptor.runtimeId, platform);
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

  async preflight(request: AgentConnectorPreflightRequest, bindingSecret: string): Promise<AgentConnectorPreflightResponse> {
    const response = await this.post('/internal/v2/connector/preflight', request, {
      kind: 'binding',
      bindingSecret,
    });
    return parseResponse(AgentConnectorPreflightResponseSchema, response, 'core preflight response failed schema parse');
  }

  async event(envelope: AgentConnectorEventEnvelope, bindingSecret: string): Promise<AgentConnectorAcceptance> {
    const response = await this.post('/internal/v2/connector/events', envelope, {
      kind: 'binding',
      bindingSecret,
    });
    return parseResponse(AgentConnectorAcceptanceSchema, response, 'core event response failed schema parse');
  }

  async deliverContext(request: AgentConnectorContextDeliveryRequest, bindingSecret: string): Promise<AgentConnectorContextDeliveryResponse> {
    const response = await this.post('/internal/v2/connector/context', request, {
      kind: 'binding',
      bindingSecret,
    });
    return parseResponse(AgentConnectorContextDeliveryResponseSchema, response, 'core Context response failed schema parse');
  }

  async replayContext(request: AgentConnectorContextReplayRequest, bindingSecret: string): Promise<AgentConnectorContextDeliveryResponse> {
    const response = await this.post('/internal/v2/connector/context/replay', request, {
      kind: 'binding',
      bindingSecret,
    });
    return parseResponse(AgentConnectorContextDeliveryResponseSchema, response, 'core Context replay response failed schema parse');
  }

  async requestRunContext(request: AgentConnectorRunContextRequest, bindingSecret: string): Promise<AgentConnectorRunContextResponse> {
    const response = await this.post('/internal/v2/connector/context/request', request, {
      kind: 'binding',
      bindingSecret,
    });
    return parseResponse(AgentConnectorRunContextResponseSchema, response, 'core explicit Context response failed schema parse');
  }

  async exchangeCapability(request: AgentConnectorCapabilityRequest, bindingSecret: string): Promise<AgentConnectorCapabilityResponse> {
    const response = await this.post('/internal/v2/connector/capability', request, { kind: 'binding', bindingSecret }, AGENT_CONNECTOR_WIRE_MAX_BYTES);
    return parseResponse(AgentConnectorCapabilityResponseSchema, response, 'core capability response failed schema parse');
  }

  async observeRunBoundary(request: AgentConnectorRunBoundaryRequest, bindingSecret: string): Promise<AgentConnectorRunBoundaryResponse> {
    const response = await this.post('/internal/v2/connector/run-boundary', request, { kind: 'binding', bindingSecret });
    return parseResponse(AgentConnectorRunBoundaryResponseSchema, response, 'core Run boundary response failed schema parse');
  }

  async reportContextHandoff(request: AgentConnectorContextHandoffRequest, bindingSecret: string): Promise<AgentConnectorContextHandoffResponse> {
    const response = await this.post('/internal/v2/connector/context/handoff', request, { kind: 'binding', bindingSecret });
    return parseResponse(AgentConnectorContextHandoffResponseSchema, response, 'core Context handoff response failed schema parse');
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
    maxResponseBytes = MAX_CORE_RESPONSE_BYTES,
  ): Promise<unknown> {
    return this.request(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      auth,
      undefined,
      maxResponseBytes,
    );
  }

  private async request(
    path: string,
    init: RequestInit,
    auth: { kind: 'bootstrap' } | { kind: 'binding'; bindingSecret: string },
    additionalHeaders: Record<string, string> = {
      'x-sapilume-contract-version': String(AGENT_CONNECTOR_CONTRACT_VERSION),
    },
    maxResponseBytes = MAX_CORE_RESPONSE_BYTES,
  ): Promise<unknown> {
    const headers = {
      ...(init.headers ?? {}),
      ...(auth.kind === 'bootstrap' ? { 'x-sapilume-connector-bootstrap': this.credential } : { 'x-sapilume-agent-binding': auth.bindingSecret }),
      ...additionalHeaders,
    } as Record<string, string>;
    if (this.platform === 'win32') {
      const win32Response = await windowsVerifiedLoopbackJson({
        port: this.port,
        runtimeId: this.runtimeId,
        maxResponseBytes,
        prepare: async () => ({
          method: init.method ?? 'GET',
          path,
          headers,
          body: typeof init.body === 'string' ? init.body : undefined,
        }),
      });
      if (!win32Response.ok) {
        const win32Candidate = win32Response.body as { error?: { code?: unknown } } | null;
        const win32Code = typeof win32Candidate?.error?.code === 'string' ? win32Candidate.error.code : 'CORE_RESPONSE_INVALID';
        throw new CoreClientError(win32Code, `core answered ${win32Response.status}: ${win32Code}`);
      }
      return win32Response.body;
    }
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${this.port}${path}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(STATUS_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new CoreClientError('CORE_UNREACHABLE', 'Sapilume core is not reachable');
    }
    const body = await readBoundedJsonResponse(response, maxResponseBytes);
    if (!response.ok) {
      const candidate = body as { error?: { code?: unknown } } | null;
      const code = typeof candidate?.error?.code === 'string' ? candidate.error.code : 'CORE_RESPONSE_INVALID';
      throw new CoreClientError(code, `core answered ${response.status}: ${code}`);
    }
    return body;
  }
}

function parseResponse<T>(
  schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false };
  },
  value: unknown,
  message: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CoreClientError('CORE_RESPONSE_INVALID', message);
  return parsed.data;
}

/** Reads the sole E-era runtime projection from the lifecycle control root's runtime directory. */
export function readConnectorRuntimeDescriptor(runtimeRoot: string): RuntimeDescriptor {
  let raw: string;
  try {
    assertNonSymlinkDirectory(runtimeRoot);
    raw = readUtf8RegularFileNoFollow(join(runtimeRoot, RUNTIME_DESCRIPTOR_FILENAME), MAX_CORE_RESPONSE_BYTES).content;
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
  return new WindowsCoreService(definitionPath === undefined ? defaultLocation : { ...defaultLocation, definitionRef: definitionPath });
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
    if (!(error instanceof CoreClientError) || !['CORE_UNREACHABLE', 'CORE_RUNTIME_DESCRIPTOR_MISSING', 'CORE_RUNTIME_IDENTITY_MISMATCH'].includes(error.code))
      throw error;
  }
  const previousRuntimeId = (() => {
    try {
      return readConnectorRuntimeDescriptor(options.dataDir).runtimeId;
    } catch (error) {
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
  let freshRuntimeAvailable = false;
  while (Date.now() < deadline) {
    await sleep(KICKSTART_POLL_INTERVAL_MS);
    try {
      if (readConnectorRuntimeDescriptor(options.dataDir).runtimeId !== previousRuntimeId) {
        freshRuntimeAvailable = true;
        break;
      }
    } catch (error) {
      if (!(error instanceof CoreClientError)) throw error;
    }
  }
  if (freshRuntimeAvailable) return operation();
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
