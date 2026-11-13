import {
  ControlCenterErrorSchema,
  type ControlCenterSession,
  type ControlCenterSessionBootstrap,
  ControlCenterSessionBootstrapSchema,
  WEB_SESSION_HEADER,
} from '@sapilume/core/control-center/system-contract';
import { decodeSession } from './session-decoder';

const WEB_SESSION_STORAGE_KEY = 'sapilume.web-session.v1';
const RESTORE_COMPLETED_STORAGE_KEY = 'sapilume.restore-completed.v2';
export type RestoreCompletedNotice = 'none' | 'verified' | 'cleanup-pending';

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

export class ApiRequestTimeout extends Error {
  readonly code = 'REQUEST_TIMEOUT';

  constructor(
    readonly path: ApiPath,
    readonly outcomeMayBeCommitted: boolean,
  ) {
    super(`request timed out: ${path}`);
    this.name = 'ApiRequestTimeout';
  }
}

/** The Core may have committed a command before its response became unreadable. */
export class ApiCommandOutcomeUnknown extends Error {
  readonly code = 'COMMAND_OUTCOME_UNKNOWN';

  constructor(
    readonly path: ApiPath,
    readonly transportFailure: unknown,
  ) {
    super(`command outcome is unknown: ${path}`);
    this.name = 'ApiCommandOutcomeUnknown';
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

export type SessionLoadFailure = 'core-unreachable' | 'session-reopen-required' | 'request-failed';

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

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

async function responseJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.body === null) return response.json();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let json = '';
  let completed = false;
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const abort = () => {
    const reason = abortReason(signal);
    void reader.cancel(reason).catch(() => undefined);
    rejectAbort(reason);
  };
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), aborted]);
      if (signal.aborted) throw abortReason(signal);
      if (chunk.done) break;
      json += decoder.decode(chunk.value, { stream: true });
    }
    completed = true;
    return JSON.parse(json + decoder.decode());
  } finally {
    signal.removeEventListener('abort', abort);
    if (!completed && !signal.aborted) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function commandFailure(response: Response, signal: AbortSignal): Promise<{ code: string; details: Record<string, unknown> | undefined }> {
  const body = await responseJson(response, signal).catch((error: unknown) => {
    if (signal.aborted) throw error;
    return null;
  });
  const parsed = ControlCenterErrorSchema.safeParse(body);
  return parsed.success ? { code: parsed.data.error.code, details: parsed.data.error.details } : { code: 'COMMAND_FAILED', details: undefined };
}

async function apiJsonResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok) {
    const failure = await commandFailure(response, signal);
    throw new ApiCommandError(failure.code, response.status, failure.details);
  }
  return responseJson(response, signal);
}

async function sessionJsonResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok) {
    const failure = await commandFailure(response, signal);
    throw new SessionLoadError(failure.code, response.status);
  }
  return responseJson(response, signal);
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
  private readonly commandTails = new Map<string, Promise<void>>();
  private generation = 0;
  private pendingBootstrapTicket: string | null | undefined;
  private csrfToken: string | null = null;
  private webSessionToken: string | null = null;

  get commandGeneration(): number {
    return this.generation;
  }

  enqueueCommand<T>(resourceKey: string, operation: () => Promise<T>): Promise<T> {
    this.generation += 1;
    const previous = this.commandTails.get(resourceKey) ?? Promise.resolve();
    const scheduled = previous.then(operation);
    const tail = scheduled.then(
      () => undefined,
      () => undefined,
    );
    this.commandTails.set(resourceKey, tail);
    void tail.finally(() => {
      if (this.commandTails.get(resourceKey) === tail) this.commandTails.delete(resourceKey);
    });
    return scheduled;
  }

  async loadSession(): Promise<ControlCenterSession> {
    const ticket = this.bootstrapTicket();
    const existingToken = ticket === null ? this.loadWebSessionToken() : null;
    const body =
      ticket === null
        ? await this.fetchBounded(
            '/api/v1/session',
            {
              headers: existingToken === null ? {} : { [WEB_SESSION_HEADER]: existingToken },
            },
            false,
            sessionJsonResponse,
          )
        : await this.fetchBounded(
            '/api/v1/session/bootstrap',
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ticket }),
            },
            true,
            sessionJsonResponse,
            {
              responseReceived: () => {
                // Headers prove Core consumed the one-time ticket even when
                // its response body is later interrupted.
                this.pendingBootstrapTicket = null;
              },
            },
          );
    const session =
      ticket === null
        ? await decodeSession(body, false)
        : await (async () => {
            const bootstrapped = await decodeSession(body, true);
            this.storeWebSessionToken(bootstrapped.sessionToken);
            const { sessionToken: _sessionToken, ...sessionWithoutToken } = bootstrapped;
            return sessionWithoutToken;
          })();
    this.csrfToken = session.csrfToken;
    return session;
  }

  async command(path: ApiPath, body?: unknown, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'POST', signal?: AbortSignal): Promise<unknown> {
    const hasBody = body !== undefined;
    return this.fetchBounded(
      path,
      {
        method,
        headers: {
          ...(hasBody ? { 'content-type': 'application/json' } : {}),
          [WEB_SESSION_HEADER]: this.loadWebSessionToken() ?? '',
          'x-sapilume-csrf': this.csrfToken ?? '',
        },
        ...(hasBody ? { body: JSON.stringify(body) } : {}),
        ...(signal === undefined ? {} : { signal }),
      },
      true,
      apiJsonResponse,
      { commandOutcomeUnknown: true },
    );
  }

  async commandForm(path: '/api/v1/sources/files', body: FormData): Promise<unknown> {
    // The browser sets the multipart boundary; only credentials are explicit.
    return this.fetchBounded(
      path,
      {
        method: 'POST',
        headers: {
          [WEB_SESSION_HEADER]: this.loadWebSessionToken() ?? '',
          'x-sapilume-csrf': this.csrfToken ?? '',
        },
        body,
      },
      true,
      apiJsonResponse,
      { commandOutcomeUnknown: true },
    );
  }

  async get(path: ApiPath, query?: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const parameters = query === undefined ? '' : new URLSearchParams(query).toString();
    const url = parameters.length === 0 ? path : `${path}?${parameters}`;
    return this.fetchBounded(
      path,
      {
        headers: { [WEB_SESSION_HEADER]: this.loadWebSessionToken() ?? '' },
        ...(signal === undefined ? {} : { signal }),
      },
      false,
      apiJsonResponse,
      { url },
    );
  }

  read<T>(schema: { parse(input: unknown): T }, path: ApiPath, query?: Record<string, string>, signal?: AbortSignal): Promise<T> {
    return this.get(path, query, signal).then((body) => schema.parse(body));
  }

  adoptRestoredSession(input: ControlCenterSessionBootstrap, cleanupPending: boolean): void {
    const session = ControlCenterSessionBootstrapSchema.parse(input);
    this.storeWebSessionToken(session.sessionToken);
    this.csrfToken = session.csrfToken;
    if (typeof window === 'undefined') return;
    try {
      window.sessionStorage?.setItem(RESTORE_COMPLETED_STORAGE_KEY, cleanupPending ? 'cleanup-pending' : '1');
    } catch {
      // The committed restore and new session remain valid without a notice.
    }
  }

  consumeRestoreCompleted(): RestoreCompletedNotice {
    if (typeof window === 'undefined') return 'none';
    try {
      const completed = window.sessionStorage?.getItem(RESTORE_COMPLETED_STORAGE_KEY);
      window.sessionStorage?.removeItem(RESTORE_COMPLETED_STORAGE_KEY);
      return completed === '1' ? 'verified' : completed === 'cleanup-pending' ? 'cleanup-pending' : 'none';
    } catch {
      return 'none';
    }
  }

  private async fetchBounded<T>(
    path: ApiPath,
    init: RequestInit,
    outcomeMayBeCommitted: boolean,
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
    options: { readonly url?: string; readonly responseReceived?: () => void; readonly commandOutcomeUnknown?: true } = {},
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timeout = globalThis.setTimeout(
      () => {
        timedOut = true;
        controller.abort();
      },
      outcomeMayBeCommitted ? 60_000 : 15_000,
    );
    const upstream = init.signal;
    const abort = () => controller.abort(upstream?.reason);
    if (upstream?.aborted) abort();
    else upstream?.addEventListener('abort', abort, { once: true });
    try {
      const response = await fetch(options.url ?? path, { ...init, signal: controller.signal });
      options.responseReceived?.();
      return await consume(response, controller.signal);
    } catch (error) {
      if (timedOut) throw new ApiRequestTimeout(path, outcomeMayBeCommitted);
      if (options.commandOutcomeUnknown === true && !upstream?.aborted && !(error instanceof ApiCommandError)) {
        throw new ApiCommandOutcomeUnknown(path, error);
      }
      throw error;
    } finally {
      globalThis.clearTimeout(timeout);
      upstream?.removeEventListener('abort', abort);
    }
  }

  private loadWebSessionToken(): string | null {
    if (this.webSessionToken !== null) return this.webSessionToken;
    try {
      const originStorage = typeof window === 'undefined' ? undefined : window.localStorage;
      this.webSessionToken = originStorage?.getItem(WEB_SESSION_STORAGE_KEY) ?? null;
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
      const search = new URLSearchParams(window.location.search);
      search.delete('sapilume-open');
      const query = search.toString();
      window.history.replaceState(null, '', `${window.location.pathname}${query.length === 0 ? '' : `?${query}`}`);
    }
    return this.pendingBootstrapTicket;
  }
}

/** One credential and ordering seam shared by the seven domain clients. */
export const browserSessionTransport = new BrowserSessionTransport();
