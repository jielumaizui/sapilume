import { request as httpRequest, type IncomingMessage } from 'node:http';
import { CoreClientError, windowsVerifiedLoopbackJson } from '@sapilume/agent-connector-bridge/core-client';
import { ControlCenterOpenTicketResponseSchema } from '../adapters/loopback-http/contracts/system.js';
import { config } from '../config.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { isCoreLivenessPayload } from '../support/core-liveness.js';
import { ControlCenterRuntimeFiles, type ControlCenterRuntimeDescriptor } from './control-center-runtime.js';

export interface OpenControlCenterOptions {
  /** Exact directory containing the lifecycle-owned runtime descriptor. */
  runtimeRoot: string;
}

export interface OpenedControlCenter {
  canonicalUrl: string;
  openUrl: string;
}

export class ControlCenterRuntimeMissing extends Error {
  readonly code = 'CONTROL_CENTER_RUNTIME_MISSING';
  constructor() {
    super('No active Sapilume core runtime descriptor was found');
    this.name = 'ControlCenterRuntimeMissing';
  }
}

export class ControlCenterRuntimeIdentityMismatch extends Error {
  readonly code = 'CONTROL_CENTER_RUNTIME_IDENTITY_MISMATCH';
  constructor() {
    super('The loopback listener does not match the active Sapilume runtime descriptor');
    this.name = 'ControlCenterRuntimeIdentityMismatch';
  }
}

export class ControlCenterBootstrapCredentialMissing extends Error {
  readonly code = 'CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_MISSING';
  constructor() {
    super('The Sapilume bootstrap credential is missing from SecureCredentialStore');
    this.name = 'ControlCenterBootstrapCredentialMissing';
  }
}

export class ControlCenterBootstrapCredentialRejected extends Error {
  readonly code = 'CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_REJECTED';
  constructor() {
    super('The running Sapilume core rejected the SecureCredentialStore credential');
    this.name = 'ControlCenterBootstrapCredentialRejected';
  }
}

export class ControlCenterOpenTicketFailed extends Error {
  readonly code = 'CONTROL_CENTER_OPEN_TICKET_FAILED';
  constructor(readonly statusCode: number) {
    super(`Sapilume core failed to issue an open ticket (${statusCode})`);
    this.name = 'ControlCenterOpenTicketFailed';
  }
}

export class ControlCenterOpenTicketResponseInvalid extends Error {
  readonly code = 'CONTROL_CENTER_OPEN_TICKET_RESPONSE_INVALID';
  constructor() {
    super('Sapilume core returned an invalid open-ticket response');
    this.name = 'ControlCenterOpenTicketResponseInvalid';
  }
}

export class ControlCenterCoreUnavailable extends Error {
  readonly code = 'CONTROL_CENTER_CORE_UNAVAILABLE';
  constructor(canonicalUrl: string, cause: unknown) {
    super(`Sapilume core is not answering on ${canonicalUrl}`, { cause });
    this.name = 'ControlCenterCoreUnavailable';
  }
}

export class ControlCenterBrowserOpenFailed extends Error {
  readonly code = 'CONTROL_CENTER_BROWSER_OPEN_FAILED';
  constructor(cause: unknown) {
    super('The OS browser-open adapter failed', { cause });
    this.name = 'ControlCenterBrowserOpenFailed';
  }
}

const MAX_CONTROL_RESPONSE_BYTES = 16 * 1024;

function readBoundedJson(response: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let failed = false;
    response.on('data', (chunk: Buffer) => {
      if (failed) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > MAX_CONTROL_RESPONSE_BYTES) {
        failed = true;
        response.destroy();
        reject(new Error('CONTROL_RESPONSE_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => {
      if (failed) {
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
      } catch (error) {
        reject(error);
      }
    });
    response.on('error', (error) => {
      if (!failed) {
        failed = true;
        reject(error);
      }
    });
  });
}

function verifyRuntimeIdentity(runtime: ControlCenterRuntimeDescriptor): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const deadline = setTimeout(() => request.destroy(new Error('CORE_OPEN_DEADLINE_EXCEEDED')), config.controlCenterOpenTimeoutMs.value);
    const resolveOnce = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(deadline);
        resolve();
      }
    };
    const rejectOnce = (error: unknown): void => {
      if (!settled) {
        settled = true;
        clearTimeout(deadline);
        reject(error);
      }
    };
    const request = httpRequest(
      {
        hostname: '127.0.0.1',
        port: runtime.port,
        path: '/health/live',
        method: 'GET',
        agent: false,
        headers: { host: `127.0.0.1:${runtime.port}` },
        timeout: config.controlCenterOpenTimeoutMs.value,
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.destroy();
          rejectOnce(new ControlCenterRuntimeIdentityMismatch());
          return;
        }
        void readBoundedJson(response).then(
          (body) => {
            if (!isCoreLivenessPayload(body, runtime.runtimeId)) {
              rejectOnce(new ControlCenterRuntimeIdentityMismatch());
              return;
            }
            resolveOnce();
          },
          () => rejectOnce(new ControlCenterRuntimeIdentityMismatch()),
        );
      },
    );
    request.on('timeout', () => request.destroy(new Error('CORE_OPEN_TIMEOUT')));
    request.on('error', (error) => rejectOnce(new ControlCenterCoreUnavailable(runtime.canonicalUrl, error)));
    request.end();
  });
}

function requestBrowserOpenUrl(runtime: ControlCenterRuntimeDescriptor, bootstrapCredential: string): Promise<string> {
  const canonical = new URL(runtime.canonicalUrl);
  return new Promise((resolve, reject) => {
    let settled = false;
    const deadline = setTimeout(() => request.destroy(new Error('CORE_OPEN_DEADLINE_EXCEEDED')), config.controlCenterOpenTimeoutMs.value);
    const resolveOnce = (openUrl: string): void => {
      if (!settled) {
        settled = true;
        clearTimeout(deadline);
        resolve(openUrl);
      }
    };
    const rejectOnce = (error: unknown): void => {
      if (!settled) {
        settled = true;
        clearTimeout(deadline);
        reject(error);
      }
    };
    const request = httpRequest(
      {
        hostname: '127.0.0.1',
        port: runtime.port,
        path: '/api/v1/session/open-ticket',
        method: 'POST',
        agent: false,
        headers: {
          host: canonical.host,
          'x-sapilume-bootstrap': bootstrapCredential,
          'content-length': '0',
        },
        timeout: config.controlCenterOpenTimeoutMs.value,
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.destroy();
          if (response.statusCode === 401) {
            rejectOnce(new ControlCenterBootstrapCredentialRejected());
            return;
          }
          rejectOnce(new ControlCenterOpenTicketFailed(response.statusCode ?? 0));
          return;
        }
        void readBoundedJson(response).then(
          (body) => {
            const parsed = ControlCenterOpenTicketResponseSchema.safeParse(body);
            if (!parsed.success) {
              rejectOnce(new ControlCenterOpenTicketResponseInvalid());
              return;
            }
            const openUrl = new URL(parsed.data.openUrl);
            if (openUrl.origin !== canonical.origin || !openUrl.hash.startsWith('#sapilume-bootstrap=')) {
              rejectOnce(new ControlCenterOpenTicketResponseInvalid());
              return;
            }
            resolveOnce(openUrl.href);
          },
          () => rejectOnce(new ControlCenterOpenTicketResponseInvalid()),
        );
      },
    );
    request.on('timeout', () => request.destroy(new Error('CORE_OPEN_TIMEOUT')));
    request.on('error', (error) => rejectOnce(new ControlCenterCoreUnavailable(runtime.canonicalUrl, error)));
    request.end();
  });
}

/** Uses only runtime metadata plus the platform credential boundary; never opens SQLite. */
export async function openControlCenter(options: OpenControlCenterOptions, platform: PlatformAdapter): Promise<OpenedControlCenter> {
  const runtime = new ControlCenterRuntimeFiles(options.runtimeRoot).read();
  if (!runtime) {
    throw new ControlCenterRuntimeMissing();
  }
  let openUrl: string;
  if (process.platform === 'win32') {
    const canonical = new URL(runtime.canonicalUrl);
    let response: Awaited<ReturnType<typeof windowsVerifiedLoopbackJson>>;
    try {
      response = await windowsVerifiedLoopbackJson({
        port: runtime.port,
        runtimeId: runtime.runtimeId,
        timeoutMs: config.controlCenterOpenTimeoutMs.value,
        maxResponseBytes: MAX_CONTROL_RESPONSE_BYTES,
        prepare: async () => {
          const bootstrapCredential = await platform.credentials.read(CONTROL_CENTER_BOOTSTRAP_SERVICE, runtime.bootstrapCredentialAccount);
          if (!bootstrapCredential) throw new ControlCenterBootstrapCredentialMissing();
          return {
            method: 'POST',
            path: '/api/v1/session/open-ticket',
            headers: {
              host: canonical.host,
              'x-sapilume-bootstrap': bootstrapCredential,
              'content-length': '0',
            },
          };
        },
      });
    } catch (error) {
      if (error instanceof CoreClientError && error.code === 'CORE_RUNTIME_IDENTITY_MISMATCH') throw new ControlCenterRuntimeIdentityMismatch();
      if (error instanceof CoreClientError && error.code === 'CORE_RESPONSE_TOO_LARGE') throw new ControlCenterOpenTicketResponseInvalid();
      if (error instanceof CoreClientError) throw new ControlCenterCoreUnavailable(runtime.canonicalUrl, error);
      throw error;
    }
    if (response.status === 401) throw new ControlCenterBootstrapCredentialRejected();
    if (response.status !== 200) throw new ControlCenterOpenTicketFailed(response.status);
    const parsed = ControlCenterOpenTicketResponseSchema.safeParse(response.body);
    if (!parsed.success) throw new ControlCenterOpenTicketResponseInvalid();
    const target = new URL(parsed.data.openUrl);
    if (target.origin !== canonical.origin || !target.hash.startsWith('#sapilume-bootstrap=')) throw new ControlCenterOpenTicketResponseInvalid();
    openUrl = target.href;
  } else {
    await verifyRuntimeIdentity(runtime);
    const bootstrapCredential = await platform.credentials.read(CONTROL_CENTER_BOOTSTRAP_SERVICE, runtime.bootstrapCredentialAccount);
    if (!bootstrapCredential) throw new ControlCenterBootstrapCredentialMissing();
    openUrl = await requestBrowserOpenUrl(runtime, bootstrapCredential);
  }
  try {
    await platform.openBrowser(openUrl);
  } catch (error) {
    throw new ControlCenterBrowserOpenFailed(error);
  }
  return { canonicalUrl: runtime.canonicalUrl, openUrl };
}
