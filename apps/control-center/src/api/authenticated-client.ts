import {
  ControlCenterErrorSchema,
  ControlCenterSessionBootstrapSchema,
  ControlCenterSessionSchema,
  WEB_SESSION_HEADER,
  type ControlCenterSession,
} from '@sapilume/core/control-center-contract';

const WEB_SESSION_STORAGE_KEY = 'sapilume.web-session.v1';

/** A failed command whose server-owned reason code remains available to its Feature. */
export class ApiCommandError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, status: number, details?: Record<string, unknown> | undefined) {
    super(`command failed with ${status}: ${code}`);
    this.name = 'ApiCommandError';
    this.code = code;
    this.details = details;
  }
}

export class SessionBootstrapError extends Error {
  constructor(readonly status: number) {
    super(`session bootstrap failed: ${status}`);
    this.name = 'SessionBootstrapError';
  }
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

/**
 * Owns the complete browser authentication transport. Feature APIs receive JSON
 * values, never credentials, headers, bootstrap tickets or a raw fetch handle.
 */
export class AuthenticatedClient {
  private csrfToken: string | null = null;
  private webSessionToken: string | null = null;

  async loadSession(): Promise<ControlCenterSession> {
    const ticket = this.takeBootstrapTicket();
    const existingToken = this.loadWebSessionToken();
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
    if (!response.ok) {
      throw new SessionBootstrapError(response.status);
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

  async postJson(path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(path, {
      method: 'POST',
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

  private loadWebSessionToken(): string | null {
    if (this.webSessionToken !== null) {
      return this.webSessionToken;
    }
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
    return this.webSessionToken;
  }

  private storeWebSessionToken(token: string): void {
    this.webSessionToken = token;
    if (typeof window !== 'undefined') {
      window.localStorage?.setItem(WEB_SESSION_STORAGE_KEY, token);
      window.sessionStorage?.removeItem(WEB_SESSION_STORAGE_KEY);
    }
  }

  private takeBootstrapTicket(): string | null {
    if (typeof window === 'undefined') {
      return null;
    }
    const parameters = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const ticket = parameters.get('sapilume-bootstrap');
    if (ticket !== null) {
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${window.location.search}`,
      );
    }
    return ticket;
  }
}

export const authenticatedClient = new AuthenticatedClient();
