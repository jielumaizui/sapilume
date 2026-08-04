import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../sqlite/database.js';
import { runMigrations } from '../sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { WebSessionStore } from '../../composition/web-sessions.js';
import { UserControl, UserControlRepository } from '../../modules/user-control/user-control.js';
import {
  buildControlCenterServer,
  NonLoopbackBindRejected,
  type ControlCenterServerOptions,
} from './server.js';

function makeServerOptions(db: SqliteDatabase): Omit<ControlCenterServerOptions, 'port'> {
  runMigrations(db, defaultMigrationsDir);
  return {
    host: '127.0.0.1',
    sessions: new WebSessionStore(db, 60_000),
    userControl: new UserControl(new UserControlRepository(db)),
    uiDir: join(mkdtempSync(join(tmpdir(), 'sapilume-ui-')), 'missing-ui'),
    cookieName: 'sapilume_session',
    sessionTtlMs: 60_000,
  };
}

describe('loopback http adapter', () => {
  let dir: string;
  let db: SqliteDatabase;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-http-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects non-loopback bind addresses', () => {
    expect(() => buildControlCenterServer({ ...makeServerOptions(db), host: '0.0.0.0', port: 1 })).toThrow(
      NonLoopbackBindRejected,
    );
    expect(() =>
      buildControlCenterServer({ ...makeServerOptions(db), host: '192.168.1.10', port: 1 }),
    ).toThrow(NonLoopbackBindRejected);
  });

  it('rejects unexpected Host headers (DNS rebinding guard)', async () => {
    const app = buildControlCenterServer({ ...makeServerOptions(db), port: 23117 });
    const ok = await app.inject({ method: 'GET', url: '/health/live', headers: { host: '127.0.0.1:23117' } });
    expect(ok.statusCode).toBe(200);
    const evil = await app.inject({ method: 'GET', url: '/health/live', headers: { host: 'evil.example.com' } });
    expect(evil.statusCode).toBe(403);
    expect(evil.json().error.code).toBe('HOST_NOT_ALLOWED');
    await app.close();
  });

  it('issues a web session cookie and a CSRF token', async () => {
    const app = buildControlCenterServer({ ...makeServerOptions(db), port: 23117 });
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: '127.0.0.1:23117' },
    });
    expect(response.statusCode).toBe(200);
    const cookie = response.headers['set-cookie'];
    expect(cookie).toContain('sapilume_session=');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    const body = response.json();
    expect(body.csrfToken).toBeTruthy();
    expect(body.preferences.onboardingCompleted).toBe(false);
    expect(body.controlCenterAddress).toBe('http://127.0.0.1:23117/');
    await app.close();
  });

  it('keeps the session stable on recovery and rotates only the CSRF token', async () => {
    const app = buildControlCenterServer({ ...makeServerOptions(db), port: 23117 });
    const host = { host: '127.0.0.1:23117' };

    const first = await app.inject({ method: 'GET', url: '/api/v1/session', headers: host });
    const cookie = (first.headers['set-cookie'] as string).split(';')[0] as string;
    const firstBody = first.json();

    const second = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { ...host, cookie },
    });
    expect(second.statusCode).toBe(200);
    expect(second.headers['set-cookie']).toBeUndefined();
    expect(second.json().sessionId).toBe(firstBody.sessionId);
    expect(second.json().csrfToken).not.toBe(firstBody.csrfToken);

    // The rotated-out token no longer authorizes writes; the fresh one does.
    const stale = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        cookie,
        'content-type': 'application/json',
        'x-sapilume-csrf': firstBody.csrfToken,
      },
      payload: { locale: 'en' },
    });
    expect(stale.statusCode).toBe(403);
    const fresh = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        cookie,
        'content-type': 'application/json',
        'x-sapilume-csrf': second.json().csrfToken,
      },
      payload: { locale: 'en' },
    });
    expect(fresh.statusCode).toBe(200);
    await app.close();
  });

  it('enforces session and CSRF on writes', async () => {
    const app = buildControlCenterServer({ ...makeServerOptions(db), port: 23117 });
    const host = { host: '127.0.0.1:23117' };

    const noCookie = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: { ...host, 'content-type': 'application/json' },
      payload: { locale: 'en' },
    });
    expect(noCookie.statusCode).toBe(401);
    expect(noCookie.json().error.code).toBe('WEB_SESSION_INVALID');

    const bootstrap = await app.inject({ method: 'GET', url: '/api/v1/session', headers: host });
    const setCookie = bootstrap.headers['set-cookie'] as string;
    const cookie = setCookie.split(';')[0] as string;
    const csrf = bootstrap.json().csrfToken as string;

    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: { ...host, cookie, 'content-type': 'application/json' },
      payload: { locale: 'en' },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().error.code).toBe('CSRF_TOKEN_MISMATCH');

    const wrongCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: { ...host, cookie, 'content-type': 'application/json', 'x-sapilume-csrf': 'wrong' },
      payload: { locale: 'en' },
    });
    expect(wrongCsrf.statusCode).toBe(403);

    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: { ...host, cookie, 'content-type': 'application/json', 'x-sapilume-csrf': csrf },
      payload: { locale: 'en' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().preferences.locale).toBe('en');
    await app.close();
  });

  it('rejects writes from foreign Origins', async () => {
    const app = buildControlCenterServer({ ...makeServerOptions(db), port: 23117 });
    const host = { host: '127.0.0.1:23117' };
    const bootstrap = await app.inject({ method: 'GET', url: '/api/v1/session', headers: host });
    const cookie = (bootstrap.headers['set-cookie'] as string).split(';')[0] as string;
    const csrf = bootstrap.json().csrfToken as string;

    const evilOrigin = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        cookie,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
        origin: 'http://evil.example.com',
      },
      payload: { locale: 'en' },
    });
    expect(evilOrigin.statusCode).toBe(403);
    expect(evilOrigin.json().error.code).toBe('ORIGIN_NOT_ALLOWED');

    const goodOrigin = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        cookie,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
        origin: 'http://127.0.0.1:23117',
      },
      payload: { locale: 'en' },
    });
    expect(goodOrigin.statusCode).toBe(200);
    await app.close();
  });

  it('rejects invalid locale values', async () => {
    const app = buildControlCenterServer({ ...makeServerOptions(db), port: 23117 });
    const host = { host: '127.0.0.1:23117' };
    const bootstrap = await app.inject({ method: 'GET', url: '/api/v1/session', headers: host });
    const cookie = (bootstrap.headers['set-cookie'] as string).split(';')[0] as string;
    const csrf = bootstrap.json().csrfToken as string;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: { ...host, cookie, 'content-type': 'application/json', 'x-sapilume-csrf': csrf },
      payload: { locale: 'fr' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('LOCALE_INVALID');
    await app.close();
  });

  it('completes onboarding through the UserControl command', async () => {
    const app = buildControlCenterServer({ ...makeServerOptions(db), port: 23117 });
    const host = { host: '127.0.0.1:23117' };
    const bootstrap = await app.inject({ method: 'GET', url: '/api/v1/session', headers: host });
    const cookie = (bootstrap.headers['set-cookie'] as string).split(';')[0] as string;
    const csrf = bootstrap.json().csrfToken as string;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/onboarding/complete',
      headers: { ...host, cookie, 'x-sapilume-csrf': csrf },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().preferences.onboardingCompleted).toBe(true);
    expect(response.json().preferences.onboardingStep).toBe('done');
    await app.close();
  });

  it('persists onboarding progress so the flow is resumable', async () => {
    const app = buildControlCenterServer({ ...makeServerOptions(db), port: 23117 });
    const host = { host: '127.0.0.1:23117' };
    const bootstrap = await app.inject({ method: 'GET', url: '/api/v1/session', headers: host });
    const cookie = (bootstrap.headers['set-cookie'] as string).split(';')[0] as string;
    const csrf = bootstrap.json().csrfToken as string;
    expect(bootstrap.json().preferences.onboardingStep).toBe('bookmark');

    const saved = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/onboarding/step',
      headers: { ...host, cookie, 'content-type': 'application/json', 'x-sapilume-csrf': csrf },
      payload: { step: 'language' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().preferences.onboardingStep).toBe('language');

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/onboarding/step',
      headers: { ...host, cookie, 'content-type': 'application/json', 'x-sapilume-csrf': csrf },
      payload: { step: 'done' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('ONBOARDING_STEP_INVALID');
    await app.close();
  });
});
