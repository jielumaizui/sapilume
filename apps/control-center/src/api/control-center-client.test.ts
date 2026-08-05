import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ControlCenterSession } from '@sapilume/core/control-center-contract';
import { ControlCenterClient } from './control-center-client';

class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function sessionFixture(): ControlCenterSession {
  return {
    sessionId: 'session-1',
    csrfToken: 'csrf-1',
    userControl: {
      userId: 'user-1',
      locale: 'en',
      onboardingStep: 'done',
      defaultProjectId: null,
    },
    projects: [],
    dataUses: [
      { useKind: 'NEW_CONVERSATION_CAPTURE', state: 'revoked', generation: 1 },
      { useKind: 'CONTEXT_DELIVERY', state: 'revoked', generation: 1 },
    ],
    agents: [],
    needsAttention: [],
    diagnostics: {
      coreVersion: '0.0.0',
      pendingJobs: 0,
      failedJobs: 0,
      recentActivity: [],
    },
    controlCenterAddress: 'http://sapilume-test.localhost:23117/',
  };
}

describe('ControlCenterClient session authentication', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exposes no arbitrary URL or raw transport command surface', () => {
    const client = new ControlCenterClient();

    expect('postJson' in client).toBe(false);
    expect('command' in client).toBe(false);
  });

  it('consumes a deep-link bootstrap ticket without replacing the route', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: {
        hash: '#sapilume-bootstrap=one-time-ticket',
        pathname: '/agents',
        search: '?inspect=agent',
      },
      history: { replaceState },
      localStorage,
      sessionStorage,
    });
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ...sessionFixture(),
          sessionToken: 'session-token-with-more-than-thirty-two-characters',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);

    await new ControlCenterClient().loadSession();

    expect(request).toHaveBeenCalledWith('/api/v1/session/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'one-time-ticket' }),
    });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/agents?inspect=agent');
    expect(localStorage.getItem('sapilume.web-session.v1')).toMatch(/session-token/);
    expect(sessionStorage.getItem('sapilume.web-session.v1')).toBeNull();
  });

  it('retains a cleared bootstrap ticket across a network failure', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    const location = {
      hash: '#sapilume-bootstrap=one-time-ticket',
      pathname: '/agents',
      search: '',
    };
    const replaceState = vi.fn(() => {
      location.hash = '';
    });
    vi.stubGlobal('window', {
      location,
      history: { replaceState },
      localStorage,
      sessionStorage,
    });
    const request = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network unavailable'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ...sessionFixture(),
            sessionToken: 'session-token-with-more-than-thirty-two-characters',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', request);
    const client = new ControlCenterClient();

    await expect(client.loadSession()).rejects.toThrow('network unavailable');
    await expect(client.loadSession()).resolves.toMatchObject({ sessionId: 'session-1' });

    expect(request).toHaveBeenNthCalledWith(1, '/api/v1/session/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'one-time-ticket' }),
    });
    expect(request).toHaveBeenNthCalledWith(2, '/api/v1/session/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'one-time-ticket' }),
    });
    expect(replaceState).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent session loads into one bootstrap request', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    vi.stubGlobal('window', {
      location: {
        hash: '#sapilume-bootstrap=one-time-ticket',
        pathname: '/',
        search: '',
      },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage,
    });
    let resolveRequest!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => {
      resolveRequest = resolve;
    });
    const request = vi.fn(() => response);
    vi.stubGlobal('fetch', request);
    const client = new ControlCenterClient();

    const first = client.loadSession();
    const second = client.loadSession();

    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(1);
    resolveRequest(
      new Response(
        JSON.stringify({
          ...sessionFixture(),
          sessionToken: 'session-token-with-more-than-thirty-two-characters',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });

  it('does not coalesce a refresh across an intervening command', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage,
    });
    let resolveInitialLoad!: (response: Response) => void;
    const initialLoad = new Promise<Response>((resolve) => {
      resolveInitialLoad = resolve;
    });
    const request = vi
      .fn()
      .mockImplementationOnce(() => initialLoad)
      .mockResolvedValueOnce(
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
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...sessionFixture(), userControl: {
          ...sessionFixture().userControl,
          locale: 'zh',
        } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', request);
    const client = new ControlCenterClient();

    const beforeCommand = client.loadSession();
    const localeCommand = client.chooseLocale('zh');
    const afterCommand = client.loadSession();

    expect(afterCommand).not.toBe(beforeCommand);
    resolveInitialLoad(
      new Response(JSON.stringify(sessionFixture()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(beforeCommand).resolves.toMatchObject({ userControl: { locale: 'en' } });
    await expect(localeCommand).resolves.toMatchObject({ locale: 'zh' });
    await expect(afterCommand).resolves.toMatchObject({ userControl: { locale: 'zh' } });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('bootstraps from the ticket when browser storage is unavailable', async () => {
    const unavailableStorage = {
      getItem: vi.fn(() => {
        throw new DOMException('storage unavailable', 'SecurityError');
      }),
      setItem: vi.fn(() => {
        throw new DOMException('storage unavailable', 'SecurityError');
      }),
      removeItem: vi.fn(() => {
        throw new DOMException('storage unavailable', 'SecurityError');
      }),
    };
    vi.stubGlobal('window', {
      location: {
        hash: '#sapilume-bootstrap=one-time-ticket',
        pathname: '/',
        search: '',
      },
      history: { replaceState: vi.fn() },
      localStorage: unavailableStorage,
      sessionStorage: unavailableStorage,
    });
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ...sessionFixture(),
          sessionToken: 'session-token-with-more-than-thirty-two-characters',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);

    await expect(new ControlCenterClient().loadSession()).resolves.toMatchObject({
      sessionId: 'session-1',
    });
    expect(request).toHaveBeenCalledWith('/api/v1/session/bootstrap', expect.any(Object));
  });

  it('migrates the legacy tab token once and sends the explicit session header', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    sessionStorage.setItem('sapilume.web-session.v1', 'legacy-token');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage,
    });
    const request = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(sessionFixture()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', request);

    await new ControlCenterClient().loadSession();

    expect(request).toHaveBeenCalledWith('/api/v1/session', {
      headers: { 'x-sapilume-web-session': 'legacy-token' },
    });
    expect(localStorage.getItem('sapilume.web-session.v1')).toBe('legacy-token');
    expect(sessionStorage.getItem('sapilume.web-session.v1')).toBeNull();
  });

  it('does not treat a user-authored restore query parameter as success', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    vi.stubGlobal('window', {
      location: {
        hash: '',
        pathname: '/data-privacy',
        search: '?sapilume-restore=complete',
      },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage,
    });

    await expect(new ControlCenterClient().consumePendingRestoreReceipt()).resolves.toBe('none');
  });

  it('renders restore success only after Core consumes its same-tab receipt', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/data-privacy', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage,
    });
    const receipt = 'r'.repeat(32);
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            restored: true,
            receipt,
            backup: {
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
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ verified: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', request);
    const client = new ControlCenterClient();

    await client.restoreBackup('/tmp/a.sapbk', true);
    expect(sessionStorage.getItem('sapilume.restore-receipt.v1')).toBe(receipt);
    const first = client.consumePendingRestoreReceipt();
    const second = client.consumePendingRestoreReceipt();
    expect(second).toBe(first);
    await expect(first).resolves.toBe('verified');

    expect(request).toHaveBeenNthCalledWith(
      2,
      '/api/v1/backup/restore/receipt',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ receipt }),
      }),
    );
    expect(sessionStorage.getItem('sapilume.restore-receipt.v1')).toBeNull();
    await expect(client.consumePendingRestoreReceipt()).resolves.toBe('none');
  });
});
