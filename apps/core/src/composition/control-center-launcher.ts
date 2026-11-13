import { CoreClientError, verifiedLoopbackJson } from '@sapilume/agent-connector-bridge/core-client';
import { ControlCenterOpenTicketResponseSchema } from '../adapters/loopback-http/contracts/system.js';
import { config } from '../config.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';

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

/** Uses only runtime metadata plus the platform credential boundary; never opens SQLite. */
export async function openControlCenter(options: OpenControlCenterOptions, platform: PlatformAdapter): Promise<OpenedControlCenter> {
  const runtime = new ControlCenterRuntimeFiles(options.runtimeRoot).read();
  if (!runtime) {
    throw new ControlCenterRuntimeMissing();
  }
  let openUrl: string;
  const canonical = new URL(runtime.canonicalUrl);
  let response: Awaited<ReturnType<typeof verifiedLoopbackJson>>;
  try {
    response = await verifiedLoopbackJson({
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
  try {
    await platform.openBrowser(openUrl);
  } catch (error) {
    throw new ControlCenterBrowserOpenFailed(error);
  }
  return { canonicalUrl: runtime.canonicalUrl, openUrl };
}
