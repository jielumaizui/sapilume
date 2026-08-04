import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError, chooseLocale, createProject, fetchSession } from './api';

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
});
