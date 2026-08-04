import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';

export interface IssuedWebSession {
  sessionId: string;
  /** Cookie secret, returned once at issue time and never stored in clear. */
  secret: string;
  /** Per-session CSRF token handed to the SPA; stored only as a hash. */
  csrfToken: string;
  expiresAtMs: number;
}

export interface VerifiedWebSession {
  sessionId: string;
}

interface WebSessionRow {
  session_id: string;
  secret_hash: string;
  csrf_token_hash: string;
  expires_at_ms: number;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Browser web sessions backed by app_web_sessions so a cookie survives core
 * restarts. The cookie carries `sessionId.secret`; the server stores hashes
 * only. No session material ever appears in URLs, logs or HTML.
 */
export class WebSessionStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly ttlMs: number,
  ) {}

  issue(): IssuedWebSession {
    this.db.prepare('DELETE FROM app_web_sessions WHERE expires_at_ms <= ?').run(Date.now());
    const session: IssuedWebSession = {
      sessionId: randomUUID(),
      secret: randomBytes(32).toString('base64url'),
      csrfToken: randomBytes(32).toString('base64url'),
      expiresAtMs: Date.now() + this.ttlMs,
    };
    this.db
      .prepare(
        `INSERT INTO app_web_sessions
           (session_id, secret_hash, csrf_token_hash, created_at_ms, expires_at_ms, last_seen_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.sessionId,
        sha256(session.secret),
        sha256(session.csrfToken),
        Date.now(),
        session.expiresAtMs,
        Date.now(),
      );
    return session;
  }

  verify(cookieValue: string | undefined): VerifiedWebSession | null {
    if (!cookieValue) {
      return null;
    }
    const separator = cookieValue.indexOf('.');
    if (separator <= 0) {
      return null;
    }
    const sessionId = cookieValue.slice(0, separator);
    const secret = cookieValue.slice(separator + 1);
    const row = this.db
      .prepare(
        'SELECT session_id, secret_hash, csrf_token_hash, expires_at_ms FROM app_web_sessions WHERE session_id = ?',
      )
      .get(sessionId) as WebSessionRow | undefined;
    if (!row || row.expires_at_ms <= Date.now() || row.secret_hash !== sha256(secret)) {
      return null;
    }
    this.db
      .prepare('UPDATE app_web_sessions SET last_seen_at_ms = ? WHERE session_id = ?')
      .run(Date.now(), sessionId);
    return { sessionId };
  }

  verifyCsrfToken(session: VerifiedWebSession, csrfToken: unknown): boolean {
    if (typeof csrfToken !== 'string' || csrfToken.length === 0) {
      return false;
    }
    const row = this.db
      .prepare('SELECT csrf_token_hash FROM app_web_sessions WHERE session_id = ?')
      .get(session.sessionId) as { csrf_token_hash: string } | undefined;
    return row !== undefined && row.csrf_token_hash === sha256(csrfToken);
  }

  /**
   * Hands the SPA a fresh CSRF token for an already verified session without
   * replacing the session itself, so a recovered cookie stays stable across
   * restarts and page loads.
   */
  rotateCsrfToken(sessionId: string): string {
    const csrfToken = randomBytes(32).toString('base64url');
    this.db
      .prepare(
        'UPDATE app_web_sessions SET csrf_token_hash = ?, last_seen_at_ms = ? WHERE session_id = ?',
      )
      .run(sha256(csrfToken), Date.now(), sessionId);
    return csrfToken;
  }
}
