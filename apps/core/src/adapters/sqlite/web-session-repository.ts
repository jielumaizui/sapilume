import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { IssuedWebSession, VerifiedWebSession, WebSessions } from '../../composition/web-sessions.js';
import type { SqliteDatabase } from './database.js';

interface WebSessionRow {
  session_id: string;
  secret_hash: string;
  csrf_token_hash: string;
  expires_at_ms: number;
}

interface WindowsWebSessionRow extends WebSessionRow {
  last_seen_at_ms: number;
}

const WINDOWS_LAST_SEEN_WRITE_INTERVAL_MS = 1_000;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function csrfToken(sessionId: string, sessionSecret: string): string {
  return createHmac('sha256', sessionSecret).update(`sapilume-csrf:${sessionId}`).digest('base64url');
}

/** SQLite adapter for persistent browser sessions. */
export class SqliteWebSessionRepository implements WebSessions {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly ttlMs: number,
  ) {}

  issue(): IssuedWebSession {
    this.db.run('DELETE FROM app_web_sessions WHERE expires_at_ms <= ?', Date.now());
    const sessionId = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const session: IssuedWebSession = {
      sessionId,
      secret,
      csrfToken: csrfToken(sessionId, secret),
      expiresAtMs: Date.now() + this.ttlMs,
    };
    this.db.run(
      `INSERT INTO app_web_sessions
         (session_id, secret_hash, csrf_token_hash, created_at_ms, expires_at_ms, last_seen_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      session.sessionId,
      sha256(session.secret),
      sha256(session.csrfToken),
      Date.now(),
      session.expiresAtMs,
      Date.now(),
    );
    return session;
  }

  verify(sessionToken: string | undefined): VerifiedWebSession | null {
    if (!sessionToken) {
      return null;
    }
    const separator = sessionToken.indexOf('.');
    if (separator <= 0) {
      return null;
    }
    const sessionId = sessionToken.slice(0, separator);
    const secret = sessionToken.slice(separator + 1);
    if (process.platform !== 'win32') {
      const row = this.db.get<WebSessionRow>(
        'SELECT session_id, secret_hash, csrf_token_hash, expires_at_ms FROM app_web_sessions WHERE session_id = ?',
        sessionId,
      );
      if (!row || row.expires_at_ms <= Date.now() || row.secret_hash !== sha256(secret)) {
        return null;
      }
      this.db.run('UPDATE app_web_sessions SET last_seen_at_ms = ? WHERE session_id = ?', Date.now(), sessionId);
      const derivedCsrfToken = csrfToken(sessionId, secret);
      if (row.csrf_token_hash !== sha256(derivedCsrfToken)) {
        return null;
      }
      return { sessionId, csrfToken: derivedCsrfToken };
    }
    const row = this.db.get<WindowsWebSessionRow>(
      'SELECT session_id, secret_hash, csrf_token_hash, expires_at_ms, last_seen_at_ms FROM app_web_sessions WHERE session_id = ?',
      sessionId,
    );
    const nowMs = Date.now();
    if (!row || row.expires_at_ms <= nowMs || row.secret_hash !== sha256(secret)) {
      return null;
    }
    if (nowMs - row.last_seen_at_ms >= WINDOWS_LAST_SEEN_WRITE_INTERVAL_MS) {
      this.db.run('UPDATE app_web_sessions SET last_seen_at_ms = ? WHERE session_id = ?', nowMs, sessionId);
    }
    const derivedCsrfToken = csrfToken(sessionId, secret);
    if (row.csrf_token_hash !== sha256(derivedCsrfToken)) {
      return null;
    }
    return { sessionId, csrfToken: derivedCsrfToken };
  }

  verifyCsrfToken(session: VerifiedWebSession, csrfToken: unknown): boolean {
    if (typeof csrfToken !== 'string' || csrfToken.length === 0) {
      return false;
    }
    const row = this.db.get<{ csrf_token_hash: string }>('SELECT csrf_token_hash FROM app_web_sessions WHERE session_id = ?', session.sessionId);
    return row !== undefined && row.csrf_token_hash === sha256(csrfToken);
  }

  revokeAll(): number {
    return this.db.run('DELETE FROM app_web_sessions').changes;
  }
}
