import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError } from './api/authenticated-client';
import { fetchSession } from './api/session-api';
import { chooseLocale } from './features/onboarding/api';
import { createProject } from './features/projects/api';
import { backupPreviewOf, restoreBackup } from './features/data-privacy/api';

describe('Control Center API client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a malformed session response at runtime', async () => {
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            sessionId: 'session-1',
            csrfToken: 'csrf-1',
            userControl: {
              userId: 'user-1',
              locale: 'en',
              onboardingStep: 'done',
              onboardingCompleted: true,
            },
            controlCenterAddress: 'http://sapilume-test.localhost:23117/',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    await expect(fetchSession()).rejects.toThrow();
  });

  it('rejects a malformed command response before it can become React state', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            userControl: {
              userId: 'user-1',
              locale: null,
              onboardingStep: 'done',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    await expect(chooseLocale('en')).rejects.toThrow();
  });

  it('preserves the server reason code on failed project commands', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'PROJECT_NAME_CONFLICT' } }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const failure = await createProject('Alpha').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiCommandError);
    expect((failure as ApiCommandError).code).toBe('PROJECT_NAME_CONFLICT');
  });

  it('rejects a malformed project command response before it can become React state', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            userControl: {
              userId: 'user-1',
              locale: 'en',
              onboardingStep: 'done',
              defaultProjectId: null,
            },
            projects: [{ projectId: '', name: 'Alpha' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    await expect(createProject('Alpha')).rejects.toThrow();
  });

  it('exposes the backup preview on the old-data confirmation error', async () => {
    const preview = {
      createdAtMs: 1_760_000_000_000,
      maxMigrationVersion: 10,
      installationId: 'installation-1',
      inventory: {
        projects: 1,
        sources: 2,
        sourceRevisions: 5,
        pendingInboxEvents: 0,
        deletionTombstones: 1,
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: 'RESTORE_MAY_REINTRODUCE_OLD_DATA', details: { backup: preview } },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    const failure = await restoreBackup('/tmp/a.sapbk', false).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiCommandError);
    expect(backupPreviewOf(failure)).toEqual(preview);
    expect(backupPreviewOf(new Error('other'))).toBeNull();
  });

  it('drops a malformed preview instead of trusting it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: 'RESTORE_MAY_REINTRODUCE_OLD_DATA',
              details: { backup: { createdAtMs: 'not-a-number' } },
            },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    const failure = await restoreBackup('/tmp/a.sapbk', false).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiCommandError);
    expect(backupPreviewOf(failure)).toBeNull();
  });
});
