export interface IssuedWebSession {
  sessionId: string;
  /** Bearer secret, returned once at issue time and never stored in clear. */
  secret: string;
  /** Per-session CSRF token handed to the SPA; stored only as a hash. */
  csrfToken: string;
  expiresAtMs: number;
}

export interface VerifiedWebSession {
  sessionId: string;
  csrfToken: string;
}

export interface WebSessions {
  issue(): IssuedWebSession;
  verify(sessionToken: string | undefined): VerifiedWebSession | null;
  verifyCsrfToken(session: VerifiedWebSession, csrfToken: unknown): boolean;
  revokeAll(): number;
}
