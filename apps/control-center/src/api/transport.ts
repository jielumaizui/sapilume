import {
  ControlCenterErrorSchema,
  ControlCenterSessionBootstrapSchema,
  ControlCenterSessionSchema,
  WEB_SESSION_HEADER,
  type ControlCenterSession,
} from '@sapilume/core/control-center/system-contract';

const WEB_SESSION_STORAGE_KEY = 'sapilume.web-session.v1';
const RESTORE_RECEIPT_STORAGE_KEY = 'sapilume.restore-receipt.v1';

export type ApiPath = `/api/v1/${string}`;

export class ApiCommandError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly details: Record<string, unknown> | undefined,
  ) {
    super(`command failed with ${status}: ${code}`);
    this.name = 'ApiCommandError';
  }
}

/** A failed initial session request with the Core-owned reason preserved. */
export class SessionLoadError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(`session load failed with ${status}: ${code}`);
    this.name = 'SessionLoadError';
  }
}

export type SessionLoadFailure =
  | 'core-unreachable'
  | 'session-reopen-required'
  | 'request-failed';

/**
 * Keeps the application gate honest: a 401 from a healthy Core is a local
 * browser-session recovery action, never evidence that the Core is offline.
 */
export function classifySessionLoadFailure(error: unknown): SessionLoadFailure {
  if (error instanceof SessionLoadError) {
    switch (error.code) {
      case 'WEB_SESSION_BOOTSTRAP_REQUIRED':
      case 'WEB_SESSION_INVALID':
      case 'WEB_BOOTSTRAP_TICKET_INVALID':
        return 'session-reopen-required';
      default:
        return 'request-failed';
    }
  }
  return error instanceof TypeError ? 'core-unreachable' : 'request-failed';
}

async function responseJson(response: Response): Promise<unknown> {
  return response.json();
}

async function commandFailure(
  response: Response,
): Promise<{ code: string; details: Record<string, unknown> | undefined }> {
  const parsed = ControlCenterErrorSchema.safeParse(await response.json().catch(() => null));
  return parsed.success
    ? { code: parsed.data.error.code, details: parsed.data.error.details }
    : { code: 'COMMAND_FAILED', details: undefined };
}

export function queryOf(input: Record<string, string | number | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(input)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, String(value)]),
  );
}

/** Owns browser credentials and never exposes a raw request interface. */
export class BrowserSessionTransport {
  private operationTail: Promise<void> = Promise.resolve();
  private generation = 0;
  private pendingBootstrapTicket: string | null | undefined;
  private pendingRestoreReceipt: string | null | undefined;
  private csrfToken: string | null = null;
  private webSessionToken: string | null = null;

  get commandGeneration(): number {
    return this.generation;
  }

  enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const scheduled = this.operationTail.then(operation);
    this.operationTail = scheduled.then(
      () => undefined,
      () => undefined,
    );
    return scheduled;
  }

  enqueueCommand<T>(operation: () => Promise<T>): Promise<T> {
    this.generation += 1;
    return this.enqueue(operation);
  }

  async loadSession(): Promise<ControlCenterSession> {
    const ticket = this.bootstrapTicket();
    const existingToken = ticket === null ? this.loadWebSessionToken() : null;
    const response =
      ticket === null
        ? await fetch('/api/v1/session', {
            headers: existingToken === null ? {} : { [WEB_SESSION_HEADER]: existingToken },
          })
        : await fetch('/api/v1/session/bootstrap', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ticket }),
          });
    if (ticket !== null) {
      // An HTTP response proves Core saw the one-time ticket. A rejected fetch
      // leaves it pending so a user retry can resubmit it.
      this.pendingBootstrapTicket = null;
    }
    if (!response.ok) {
      const failure = await commandFailure(response);
      throw new SessionLoadError(failure.code, response.status);
    }

    const body = await responseJson(response);
    const session =
      ticket === null
        ? ControlCenterSessionSchema.parse(body)
        : (() => {
            const bootstrapped = ControlCenterSessionBootstrapSchema.parse(body);
            this.storeWebSessionToken(bootstrapped.sessionToken);
            const { sessionToken: _sessionToken, ...sessionWithoutToken } = bootstrapped;
            return ControlCenterSessionSchema.parse(sessionWithoutToken);
          })();
    this.csrfToken = session.csrfToken;
    return session;
  }

  async command(
    path: ApiPath,
    body?: unknown,
    method: 'POST' | 'PUT' | 'DELETE' = 'POST',
  ): Promise<unknown> {
    const response = await fetch(path, {
      method,
      headers: {
        'content-type': 'application/json',
        [WEB_SESSION_HEADER]: this.loadWebSessionToken() ?? '',
        'x-sapilume-csrf': this.csrfToken ?? '',
      },
      body: JSON.stringify(body ?? {}),
    });
    if (!response.ok) {
      const failure = await commandFailure(response);
      throw new ApiCommandError(failure.code, response.status, failure.details);
    }
    return responseJson(response);
  }

  async commandForm(path: '/api/v1/sources/files', body: FormData): Promise<unknown> {
    // The browser sets the multipart boundary; only credentials are explicit.
    const response = await fetch(path, {
      method: 'POST',
      headers: {
        [WEB_SESSION_HEADER]: this.loadWebSessionToken() ?? '',
        'x-sapilume-csrf': this.csrfToken ?? '',
      },
      body,
    });
    if (!response.ok) {
      const failure = await commandFailure(response);
      throw new ApiCommandError(failure.code, response.status, failure.details);
    }
    return responseJson(response);
  }

  async get(path: ApiPath, query?: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const url = query === undefined ? path : `${path}?${new URLSearchParams(query).toString()}`;
    const response = await fetch(url, {
      headers: { [WEB_SESSION_HEADER]: this.loadWebSessionToken() ?? '' },
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) {
      const failure = await commandFailure(response);
      throw new ApiCommandError(failure.code, response.status, failure.details);
    }
    return responseJson(response);
  }

  read<T>(
    schema: { parse(input: unknown): T },
    path: ApiPath,
    query?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.get(path, query, signal).then((body) => schema.parse(body));
  }

  rememberRestoreReceipt(receipt: string): void {
    this.pendingRestoreReceipt = receipt;
    if (typeof window === 'undefined') return;
    try {
      window.sessionStorage?.setItem(RESTORE_RECEIPT_STORAGE_KEY, receipt);
    } catch {
      // The restore remains complete; only its post-reload notice is unavailable.
    }
  }

  restoreReceipt(): string | null {
    if (this.pendingRestoreReceipt !== undefined) return this.pendingRestoreReceipt;
    try {
      this.pendingRestoreReceipt =
        typeof window === 'undefined'
          ? null
          : (window.sessionStorage?.getItem(RESTORE_RECEIPT_STORAGE_KEY) ?? null);
    } catch {
      this.pendingRestoreReceipt = null;
    }
    return this.pendingRestoreReceipt;
  }

  forgetRestoreReceipt(): void {
    this.pendingRestoreReceipt = null;
    if (typeof window === 'undefined') return;
    try {
      window.sessionStorage?.removeItem(RESTORE_RECEIPT_STORAGE_KEY);
    } catch {
      // The in-memory owner is already cleared; stale storage cannot prove success.
    }
  }

  private loadWebSessionToken(): string | null {
    if (this.webSessionToken !== null) return this.webSessionToken;
    try {
      const originStorage = typeof window === 'undefined' ? undefined : window.localStorage;
      const legacyTabStorage = typeof window === 'undefined' ? undefined : window.sessionStorage;
      this.webSessionToken = originStorage?.getItem(WEB_SESSION_STORAGE_KEY) ?? null;
      if (this.webSessionToken === null) {
        const legacyToken = legacyTabStorage?.getItem(WEB_SESSION_STORAGE_KEY) ?? null;
        if (legacyToken !== null) {
          this.webSessionToken = legacyToken;
          originStorage?.setItem(WEB_SESSION_STORAGE_KEY, legacyToken);
          legacyTabStorage?.removeItem(WEB_SESSION_STORAGE_KEY);
        }
      }
    } catch {
      // The current page can still authenticate with an in-memory token.
    }
    return this.webSessionToken;
  }

  private storeWebSessionToken(token: string): void {
    this.webSessionToken = token;
    if (typeof window === 'undefined') return;
    try {
      window.localStorage?.setItem(WEB_SESSION_STORAGE_KEY, token);
    } catch {
      // The current page remains authenticated through the in-memory token.
    }
    try {
      window.sessionStorage?.removeItem(WEB_SESSION_STORAGE_KEY);
    } catch {
      // Legacy cleanup is best-effort when tab storage is unavailable.
    }
  }

  private bootstrapTicket(): string | null {
    if (this.pendingBootstrapTicket !== undefined) return this.pendingBootstrapTicket;
    if (typeof window === 'undefined') {
      this.pendingBootstrapTicket = null;
      return null;
    }
    const parameters = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    this.pendingBootstrapTicket = parameters.get('sapilume-bootstrap');
    if (this.pendingBootstrapTicket !== null) {
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${window.location.search}`,
      );
    }
    return this.pendingBootstrapTicket;
  }
}

/** One credential and ordering seam shared by the seven domain clients. */
export const browserSessionTransport = new BrowserSessionTransport();
