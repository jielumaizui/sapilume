import { afterEach, describe, expect, it, vi } from 'vitest';
import { SystemClient } from './api/system-client';
import { ApiCommandError, BrowserSessionTransport } from './api/transport';
import { UserControlClient } from './api/user-control-client';

function makeClients() {
  const transport = new BrowserSessionTransport();
  return {
    system: new SystemClient(transport),
    userControl: new UserControlClient(transport),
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

  it('serializes overlapping commands that return authoritative session fragments', async () => {
    let resolveLocale!: (response: Response) => void;
    const localeResponse = new Promise<Response>((resolve) => {
      resolveLocale = resolve;
    });
    const request = vi
      .fn()
      .mockImplementationOnce(() => localeResponse)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            userControl: {
              userId: 'user-1',
              locale: 'zh',
              onboardingStep: 'done',
              defaultProjectId: 'project-1',
            },
            projects: [{ projectId: 'project-1', name: 'Alpha' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', request);
    const clients = makeClients();

    const localeCommand = clients.userControl.chooseLocale('zh');
    const projectCommand = clients.userControl.selectProject('project-1');
    await Promise.resolve();

    expect(request).toHaveBeenCalledTimes(1);
    resolveLocale(
      new Response(
        JSON.stringify({
          userControl: {
            userId: 'user-1',
            locale: 'zh',
            onboardingStep: 'done',
            defaultProjectId: null,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    await expect(localeCommand).resolves.toMatchObject({ locale: 'zh' });
    await expect(projectCommand).resolves.toMatchObject({
      userControl: { locale: 'zh', defaultProjectId: 'project-1' },
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(
      1,
      '/api/v1/user-control/locale',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      '/api/v1/user-control/projects/select',
      expect.objectContaining({ method: 'POST' }),
    );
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

    const failure = await makeClients().userControl
      .createProject('Alpha')
      .catch((error: unknown) => error);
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

    await expect(makeClients().userControl.createProject('Alpha')).rejects.toThrow();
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
        dataUseGrants: null,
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

    const client = makeClients().system;
    const failure = await client
      .restoreBackup('/tmp/a.sapbk', false)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiCommandError);
    expect(client.backupPreviewOf(failure)).toEqual(preview);
    expect(client.backupPreviewOf(new Error('other'))).toBeNull();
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

    const client = makeClients().system;
    const failure = await client
      .restoreBackup('/tmp/a.sapbk', false)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiCommandError);
    expect(client.backupPreviewOf(failure)).toBeNull();
  });
});
