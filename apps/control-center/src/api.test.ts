import { afterEach, describe, expect, it, vi } from 'vitest';
import { SystemClient } from './api/system-client';
import { ApiCommandError, BrowserSessionTransport } from './api/transport';
import { ModelProfileClient } from './api/model-profile-client';
import { UserControlClient } from './api/user-control-client';

function makeClients() {
  const transport = new BrowserSessionTransport();
  return {
    system: new SystemClient(transport),
    userControl: new UserControlClient(transport),
    modelProfiles: new ModelProfileClient(transport),
  };
}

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

    await expect(makeClients().system.loadSession()).rejects.toThrow();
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

    await expect(makeClients().userControl.chooseLocale('en')).rejects.toThrow();
  });

  it('preserves a bodyless command without inventing an empty JSON payload', async () => {
    const request = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ changed: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', request);

    await expect(
      new BrowserSessionTransport().command('/api/v1/agent-runs/run-1/suggestion-dismissals/CONTEXT_ATTEMPT_FAILED', undefined, 'PUT'),
    ).resolves.toEqual({
      changed: true,
    });

    const init = request.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe('PUT');
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).has('content-type')).toBe(false);
  });

  it('serializes overlapping commands that return authoritative session fragments', async () => {
    let resolveLocale!: (response: Response) => void;
    let rejectLocale!: (error: unknown) => void;
    const localeResponse = new Promise<Response>((resolve, reject) => {
      resolveLocale = resolve;
      rejectLocale = reject;
    });
    const request = vi
      .fn()
      .mockImplementationOnce(() => localeResponse)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            userControl: {
              userId: 'user-1',
              locale: null,
              onboardingStep: 'bookmark',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', request);
    const clients = makeClients();

    const localeCommand = clients.userControl.chooseLocale('zh');
    const restartCommand = clients.userControl.restartOnboarding();
    try {
      await Promise.resolve();

      expect(request).toHaveBeenCalledTimes(1);
      resolveLocale(
        new Response(
          JSON.stringify({
            userControl: {
              userId: 'user-1',
              locale: 'zh',
              onboardingStep: 'done',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

      await expect(localeCommand).resolves.toMatchObject({ locale: 'zh' });
      await expect(restartCommand).resolves.toMatchObject({ onboardingStep: 'bookmark' });
      expect(request).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenNthCalledWith(1, '/api/v1/user-control/locale', expect.objectContaining({ method: 'POST' }));
      expect(request).toHaveBeenNthCalledWith(2, '/api/v1/user-control/onboarding/restart', expect.objectContaining({ method: 'POST' }));
      expect((request.mock.calls[1]?.[1] as RequestInit).body).toBe('{}');
    } catch (error) {
      if (process.platform === 'win32') {
        rejectLocale(error);
        await Promise.allSettled([localeCommand, restartCommand]);
      }
      throw error;
    }
  });

  it('preserves the server reason code on failed user-control commands', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'USER_CONTROL_TRANSITION_INVALID' } }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const failure = await makeClients()
      .userControl.restartOnboarding()
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiCommandError);
    expect((failure as ApiCommandError).code).toBe('USER_CONTROL_TRANSITION_INVALID');
  });

  it('keeps evidence-answer qualification on one typed read and command surface', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            state: 'UNQUALIFIED',
            qualifiedModes: 0,
            executableModes: 1,
            modelIdentityKind: null,
            expiresAtMs: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            state: 'QUALIFIED',
            qualifiedModes: 1,
            executableModes: 1,
            modelIdentityKind: 'IMMUTABLE_REVISION',
            expiresAtMs: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', request);
    const client = makeClients().modelProfiles;

    await expect(client.evidenceAnswerQualificationStatus()).resolves.toMatchObject({
      state: 'UNQUALIFIED',
      qualifiedModes: 0,
    });
    await expect(client.qualifyEvidenceAnswer('IMMUTABLE_REVISION')).resolves.toMatchObject({
      state: 'QUALIFIED',
      qualifiedModes: 1,
    });
    expect(request).toHaveBeenNthCalledWith(
      1,
      '/api/v1/evidence-answer/qualification',
      expect.objectContaining({ headers: expect.any(Object), signal: expect.any(AbortSignal) }),
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      '/api/v1/evidence-answer/qualification',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ modelIdentityKind: 'IMMUTABLE_REVISION' }),
      }),
    );
  });

  it('preserves the stable SAPBK02 authentication error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: 'BACKUP_AUTHENTICATION_FAILED' },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    const client = makeClients().system;
    const failure = await client.restoreBackup('/tmp/a.sapbk').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiCommandError);
    expect((failure as ApiCommandError).code).toBe('BACKUP_AUTHENTICATION_FAILED');
  });

  it('preserves the backup resource-limit error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: 'BACKUP_RESOURCE_LIMIT_EXCEEDED',
            },
          }),
          { status: 413, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    const client = makeClients().system;
    const failure = await client.restoreBackup('/tmp/a.sapbk').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiCommandError);
    expect((failure as ApiCommandError).code).toBe('BACKUP_RESOURCE_LIMIT_EXCEEDED');
  });
});
