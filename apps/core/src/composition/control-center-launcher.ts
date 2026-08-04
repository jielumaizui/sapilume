import { request as httpRequest } from 'node:http';
import { ControlCenterOpenTicketResponseSchema } from '../adapters/loopback-http/control-center-contract.js';
import { config } from '../config.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import {
  ControlCenterRuntimeFiles,
  type ControlCenterRuntimeDescriptor,
} from './control-center-runtime.js';

export interface OpenControlCenterOptions {
  dataDir?: string | undefined;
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

function requestBrowserOpenUrl(
  runtime: ControlCenterRuntimeDescriptor,
  bootstrapCredential: string,
): Promise<string> {
  const canonical = new URL(runtime.canonicalUrl);
  return new Promise((resolve, reject) => {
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
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          if (response.statusCode !== 200) {
            if (response.statusCode === 401) {
              reject(new ControlCenterBootstrapCredentialRejected());
              return;
            }
            reject(new ControlCenterOpenTicketFailed(response.statusCode ?? 0));
            return;
          }
          let body: unknown;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
          } catch {
            reject(new ControlCenterOpenTicketResponseInvalid());
            return;
          }
          const parsed = ControlCenterOpenTicketResponseSchema.safeParse(body);
          if (!parsed.success) {
            reject(new ControlCenterOpenTicketResponseInvalid());
            return;
          }
          const openUrl = new URL(parsed.data.openUrl);
          if (
            openUrl.origin !== canonical.origin ||
            !openUrl.hash.startsWith('#sapilume-bootstrap=')
          ) {
            reject(new ControlCenterOpenTicketResponseInvalid());
            return;
          }
          resolve(openUrl.href);
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('CORE_OPEN_TIMEOUT')));
    request.on('error', (error) =>
      reject(new ControlCenterCoreUnavailable(runtime.canonicalUrl, error)),
    );
    request.end();
  });
}

/** Uses only runtime metadata plus the platform credential boundary; never opens SQLite. */
export async function openControlCenter(
  options: OpenControlCenterOptions,
  platform: PlatformAdapter,
): Promise<OpenedControlCenter> {
  const dataDir =
    options.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? platform.defaultDataDir();
  const runtime = new ControlCenterRuntimeFiles(dataDir).read();
  if (!runtime) {
    throw new ControlCenterRuntimeMissing();
  }
  const bootstrapCredential = await platform.credentials.read(
    CONTROL_CENTER_BOOTSTRAP_SERVICE,
    runtime.installationId,
  );
  if (!bootstrapCredential) {
    throw new ControlCenterBootstrapCredentialMissing();
  }
  const openUrl = await requestBrowserOpenUrl(runtime, bootstrapCredential);
  try {
    await platform.openBrowser(openUrl);
  } catch (error) {
    throw new ControlCenterBrowserOpenFailed(error);
  }
  return { canonicalUrl: runtime.canonicalUrl, openUrl };
}
