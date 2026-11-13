import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionFixture } from '../test-support/session-fixture';
import { MemoryStorage, makeClients, RecordingTransport, stalledJsonResponse } from '../test-support/vertical-client-fixture';
import { DataLifecycleClient } from './data-lifecycle-client';
import { DirectoryBindingsClient } from './directory-bindings-client';
import { PortableArchiveClient } from './portable-archive-client';
import { ApiCommandOutcomeUnknown, type ApiPath, ApiRequestTimeout, BrowserSessionTransport, classifySessionLoadFailure, SessionLoadError } from './transport';
import { UserControlClient } from './user-control-client';

describe('vertical clients session authentication', () => {
  it.each([null, '123e4567-e89b-42d3-a456-426614174000'])('cancels a portable archive status body without a mutation (operation %s)', async (operationId) => {
    const stalled = stalledJsonResponse();
    const request = vi.fn().mockResolvedValue(stalled.response);
    vi.stubGlobal('fetch', request);
    const controller = new AbortController();
    const client = new PortableArchiveClient();
    const pending = operationId === null ? client.current(controller.signal) : client.status(operationId, controller.signal);
    const settled = pending.catch((error: unknown) => error);
    try {
      await Promise.resolve();
      await Promise.resolve();
      controller.abort();
      await expect(settled).resolves.toMatchObject({ name: 'AbortError' });
      expect(stalled.cancel).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledExactlyOnceWith(
        `/api/v1/portable-archives/${operationId ?? 'current'}`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      const init = request.mock.calls[0]?.[1] as RequestInit;
      expect(init.method ?? 'GET').toBe('GET');
      expect(init.body).toBeUndefined();
    } finally {
      controller.abort();
      stalled.dispose();
      await settled;
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([null, 'next'])('stops active binding pagination when a late page arrives after cancellation (cursor %s)', async (nextCursor) => {
    const client = new DirectoryBindingsClient();
    let resolve!: (value: Awaited<ReturnType<typeof client.directoryBindings>>) => void;
    const read = vi.spyOn(client, 'directoryBindings').mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const controller = new AbortController();
    const reason = new Error('read owner retired');
    const result = client.activeDirectoryBindings(controller.signal);
    const rejected = expect(result).rejects.toBe(reason);
    try {
      expect(read).toHaveBeenCalledWith({}, controller.signal);
      controller.abort(reason);
      resolve({
        bindings: [
          {
            bindingId: 'active-1',
            rootPath: '/isolated/active-1',
            state: 'ACTIVE',
            scanGeneration: 0,
            grantPermissionId: null,
            activeSourceCount: 0,
            createdAtMs: 1,
            updatedAtMs: 1,
            latestScan: null,
          },
        ],
        nextCursor,
      });
      await rejected;
      expect(read).toHaveBeenCalledTimes(1);
      await expect(client.activeDirectoryBindings(controller.signal)).rejects.toBe(reason);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort(reason);
      resolve({ bindings: [], nextCursor: null });
      await rejected;
      read.mockRestore();
    }
  });

  it('follows binding cursors until every ACTIVE row is collected and stops before retired-only pages', async () => {
    const binding = (bindingId: string, state: 'ACTIVE' | 'RETIRED') => ({
      bindingId,
      rootPath: `/${bindingId}`,
      state,
      scanGeneration: 0,
      grantPermissionId: null,
      activeSourceCount: 0,
      createdAtMs: 1,
      updatedAtMs: 1,
      latestScan: null,
    });
    class BindingPageTransport extends BrowserSessionTransport {
      readonly queries: Array<Record<string, string> | undefined> = [];
      private readonly pages: unknown[] = [
        { bindings: [binding('active-1', 'ACTIVE')], nextCursor: 'cursor-1' },
        { bindings: [binding('active-2', 'ACTIVE'), binding('retired-1', 'RETIRED')], nextCursor: 'cursor-2' },
        { bindings: [binding('retired-2', 'RETIRED')], nextCursor: null },
      ];

      override read<T>(schema: { parse(input: unknown): T }, _path: ApiPath, query?: Record<string, string>): Promise<T> {
        this.queries.push(query);
        return Promise.resolve(schema.parse(this.pages.shift()));
      }
    }
    const transport = new BindingPageTransport();
    const active = await new DirectoryBindingsClient(transport).activeDirectoryBindings();
    expect(active.map((candidate) => candidate.bindingId)).toEqual(['active-1', 'active-2']);
    expect(transport.queries).toEqual([{}, { cursor: 'cursor-1' }]);
  });

  it('exposes no arbitrary URL or raw transport command surface', () => {
    const clients = makeClients();

    for (const client of Object.values(clients)) {
      expect('postJson' in client).toBe(false);
      expect('command' in client).toBe(false);
    }
  });

  it('consumes a deep-link bootstrap ticket without replacing the route', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: {
        hash: '#sapilume-bootstrap=one-time-ticket',
        pathname: '/agents',
        search: '?inspect=agent&sapilume-open=navigation-nonce',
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

    await makeClients().system.loadSession();

    expect(request).toHaveBeenCalledWith(
      '/api/v1/session/bootstrap',
      expect.objectContaining({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: 'one-time-ticket' }),
        signal: expect.any(AbortSignal),
      }),
    );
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
    const client = makeClients().system;

    await expect(client.loadSession()).rejects.toThrow('network unavailable');
    await expect(client.loadSession()).resolves.toMatchObject({ sessionId: 'session-1' });

    expect(request).toHaveBeenNthCalledWith(
      1,
      '/api/v1/session/bootstrap',
      expect.objectContaining({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: 'one-time-ticket' }),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      '/api/v1/session/bootstrap',
      expect.objectContaining({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: 'one-time-ticket' }),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(replaceState).toHaveBeenCalledTimes(1);
  });

  it('does not replay a bootstrap ticket after headers arrive and its response body times out', async () => {
    vi.useFakeTimers();
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    const location = {
      hash: '#sapilume-bootstrap=one-time-ticket',
      pathname: '/agents',
      search: '',
    };
    vi.stubGlobal('window', {
      location,
      history: {
        replaceState: vi.fn(() => {
          location.hash = '';
        }),
      },
      localStorage,
      sessionStorage,
    });
    const stalled = stalledJsonResponse();
    const request = vi
      .fn()
      .mockResolvedValueOnce(stalled.response)
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sessionFixture()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', request);
    const client = makeClients().system;
    const pending = client.loadSession();
    const observedFailure = pending.catch((error: unknown) => error);
    try {
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(60_000);

      await expect(observedFailure).resolves.toMatchObject({ path: '/api/v1/session/bootstrap', outcomeMayBeCommitted: true });
      await expect(client.loadSession()).resolves.toMatchObject({ sessionId: 'session-1' });
      expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/v1/session/bootstrap', '/api/v1/session']);
      expect(stalled.cancel).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stalled.dispose();
      await observedFailure;
    }
  });

  it('preserves an invalid browser-session reason instead of treating Core as unreachable', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    localStorage.setItem('sapilume.web-session.v1', 'stale-session-token');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'WEB_SESSION_INVALID' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const failure = await makeClients()
      .system.loadSession()
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SessionLoadError);
    if (!(failure instanceof SessionLoadError)) throw failure;
    expect(failure).toMatchObject({ code: 'WEB_SESSION_INVALID', status: 401 });
    expect(classifySessionLoadFailure(failure)).toBe('session-reopen-required');
  });

  it('never trusts a tab-scoped session token after the origin-scoped owner replaced it', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    sessionStorage.setItem('sapilume.web-session.v1', 'stale-tab-token');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage,
    });
    const request = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'WEB_SESSION_BOOTSTRAP_REQUIRED' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', request);

    const failure = await makeClients()
      .system.loadSession()
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'WEB_SESSION_BOOTSTRAP_REQUIRED', status: 401 });
    expect(request).toHaveBeenCalledWith(
      '/api/v1/session',
      expect.objectContaining({
        headers: {},
        signal: expect.any(AbortSignal),
      }),
    );
    expect(localStorage.getItem('sapilume.web-session.v1')).toBeNull();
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
    const client = makeClients().system;

    const first = client.loadSession();
    const second = client.loadSession();
    const settled = Promise.allSettled([first, second]);

    try {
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
    } finally {
      resolveRequest(
        new Response(JSON.stringify({ ...sessionFixture(), sessionToken: 'session-token-with-more-than-thirty-two-characters' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await settled;
    }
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
    let sessionRequests = 0;
    const request = vi.fn((url: string) => {
      if (url === '/api/v1/user-control/locale') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              userControl: { userId: 'user-1', locale: 'zh', onboardingStep: 'done' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }
      sessionRequests += 1;
      if (sessionRequests === 1) return initialLoad;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ...sessionFixture(),
            userControl: {
              ...sessionFixture().userControl,
              locale: 'zh',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });
    vi.stubGlobal('fetch', request);
    const clients = makeClients();

    const beforeCommand = clients.system.loadSession();
    const localeCommand = clients.userControl.chooseLocale('zh');
    const afterCommand = clients.system.loadSession();
    const settled = Promise.allSettled([beforeCommand, localeCommand, afterCommand]);

    try {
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
    } finally {
      resolveInitialLoad(new Response(JSON.stringify(sessionFixture()), { status: 200, headers: { 'content-type': 'application/json' } }));
      await settled;
    }
  });

  it('serializes only the same command resource and never freezes unrelated work', async () => {
    const transport = new BrowserSessionTransport();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];
    const first = transport.enqueueCommand('source:one', async () => {
      order.push('first-start');
      await firstGate;
      order.push('first-end');
    });
    const sameResource = transport.enqueueCommand('source:one', async () => {
      order.push('same-start');
    });
    const unrelated = transport.enqueueCommand('source:two', async () => {
      order.push('other-start');
    });
    const settled = Promise.allSettled([first, sameResource, unrelated]);

    try {
      await unrelated;
      expect(order).toEqual(['first-start', 'other-start']);
      releaseFirst();
      await Promise.all([first, sameResource]);
      expect(order).toEqual(['first-start', 'other-start', 'first-end', 'same-start']);
    } finally {
      releaseFirst();
      await settled;
    }
  });

  it('uses one owner key for configuration and DataUse commands that can touch the same fact', async () => {
    const transport = new RecordingTransport();
    const userControl = new UserControlClient(transport);
    const dataLifecycle = new DataLifecycleClient(transport);

    await Promise.all([
      userControl.changeConfiguration([{ key: 'context.max_items', value: 4, expectedRevision: 1 }]),
      userControl.resetConfiguration('context.max_items', 1),
      dataLifecycle.grantDataUse('CONTEXT_DELIVERY', { agentRegistrationId: 'agent-1' }),
      dataLifecycle.revokeDataUse('permission-1'),
    ]);

    expect(transport.keys).toEqual(['configuration', 'configuration', 'data-use', 'data-use']);
  });

  it('bounds a hung command and preserves the unknown commit outcome', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
      ),
    );
    const controller = new AbortController();
    const pending = new BrowserSessionTransport().command('/api/v1/cognition-commands', {}, 'POST', controller.signal);
    const observedFailure = pending.catch((error: unknown) => error);

    try {
      await vi.advanceTimersByTimeAsync(60_000);

      const failure = await observedFailure;
      expect(failure).toBeInstanceOf(ApiRequestTimeout);
      expect(failure).toMatchObject({
        path: '/api/v1/cognition-commands',
        outcomeMayBeCommitted: true,
      });
    } finally {
      controller.abort();
      await observedFailure;
    }
  });

  it('preserves an unknown command outcome when the server commits before its socket disconnects', async () => {
    let committed = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        committed = true;
        throw new TypeError('socket disconnected before the response');
      }),
    );

    const failure = await new BrowserSessionTransport().command('/api/v1/backup/create', {}).catch((error: unknown) => error);

    expect(committed).toBe(true);
    expect(failure).toBeInstanceOf(ApiCommandOutcomeUnknown);
    expect(failure).toMatchObject({
      code: 'COMMAND_OUTCOME_UNKNOWN',
      path: '/api/v1/backup/create',
      transportFailure: expect.any(TypeError),
    });
  });

  it('propagates external cancellation through a headers-ready response body and cancels its stream', async () => {
    vi.useFakeTimers();
    const stalled = stalledJsonResponse();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stalled.response));
    const controller = new AbortController();
    const pending = new BrowserSessionTransport().get('/api/v1/sources', undefined, controller.signal);
    const observedFailure = pending.catch((error: unknown) => error);
    try {
      await Promise.resolve();
      await Promise.resolve();

      controller.abort();
      await vi.advanceTimersByTimeAsync(15_000);

      await expect(observedFailure).resolves.toMatchObject({ name: 'AbortError' });
      expect(stalled.cancel).toHaveBeenCalledOnce();
    } finally {
      stalled.dispose();
      await observedFailure;
    }
  });

  it('preserves external cancellation through error response body normalization', async () => {
    const stalled = stalledJsonResponse(500);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stalled.response));
    const controller = new AbortController();
    const pending = new BrowserSessionTransport().command('/api/v1/backup/create', {}, 'POST', controller.signal);
    const observedFailure = pending.catch((error: unknown) => error);
    try {
      await Promise.resolve();
      await Promise.resolve();

      controller.abort();

      await expect(observedFailure).resolves.toMatchObject({ name: 'AbortError' });
      expect(stalled.cancel).toHaveBeenCalledOnce();
    } finally {
      stalled.dispose();
      await observedFailure;
    }
  });

  it('keeps the read deadline active until a headers-ready success body is consumed', async () => {
    vi.useFakeTimers();
    const stalled = stalledJsonResponse();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stalled.response));
    const pending = new BrowserSessionTransport().get('/api/v1/sources');
    let settled = false;
    const observedFailure = pending
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    try {
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(15_000);

      expect(settled).toBe(true);
      await expect(observedFailure).resolves.toMatchObject({ path: '/api/v1/sources', outcomeMayBeCommitted: false });
      expect(stalled.cancel).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stalled.dispose();
      await observedFailure;
    }
  });

  it('keeps the unknown-commit deadline through an error body and releases the same-resource queue', async () => {
    vi.useFakeTimers();
    const stalled = stalledJsonResponse(500);
    const request = vi
      .fn()
      .mockResolvedValueOnce(stalled.response)
      .mockResolvedValueOnce(new Response(JSON.stringify({ settled: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', request);
    const transport = new BrowserSessionTransport();
    const first = transport.enqueueCommand('backup', () => transport.command('/api/v1/backup/create', {}));
    const observedFailure = first.catch((error: unknown) => error);
    const next = transport.enqueueCommand('backup', () => transport.command('/api/v1/backup/create', {}));
    try {
      await Promise.resolve();
      expect(request).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);

      await expect(observedFailure).resolves.toMatchObject({ path: '/api/v1/backup/create', outcomeMayBeCommitted: true });
      await expect(next).resolves.toEqual({ settled: true });
      expect(request).toHaveBeenCalledTimes(2);
      expect(stalled.cancel).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stalled.dispose();
      await Promise.allSettled([first, next]);
    }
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

    await expect(makeClients().system.loadSession()).resolves.toMatchObject({
      sessionId: 'session-1',
    });
    expect(request).toHaveBeenCalledWith('/api/v1/session/bootstrap', expect.any(Object));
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

    expect(makeClients().system.consumeRestoreCompleted()).toBe('none');
  });

  it.each([false, true])('adopts the regenerated post-restore session before recording completion (cleanup pending: %s)', async (cleanupPending) => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/data-privacy', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage,
    });
    const request = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          restored: true,
          cleanupPending,
          backup: {
            createdAtMs: 1_760_000_000_000,
            schemaFamily: 'sapilume-global-v1',
            schemaVersion: 1,
            installationId: 'installation-1',
            inventory: {
              sources: 2,
              sourceRevisions: 5,
              cognitions: 3,
              pendingOwnerWork: 0,
              deletionTombstones: 1,
              dataUseGrants: 2,
            },
          },
          session: {
            ...sessionFixture(),
            sessionId: 'restored-session',
            csrfToken: 'restored-csrf',
            sessionToken: 'restored-session-token-with-more-than-thirty-two-characters',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);
    const client = makeClients().system;

    await client.restoreBackup('/tmp/a.sapbk');
    expect(localStorage.getItem('sapilume.web-session.v1')).toContain('restored-session-token');
    expect(sessionStorage.getItem('sapilume.restore-completed.v2')).toBe(cleanupPending ? 'cleanup-pending' : '1');
    expect(client.consumeRestoreCompleted()).toBe(cleanupPending ? 'cleanup-pending' : 'verified');
    expect(sessionStorage.getItem('sapilume.restore-completed.v2')).toBeNull();
    expect(client.consumeRestoreCompleted()).toBe('none');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps the current browser session identity when restore is rejected before publication', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    localStorage.setItem('sapilume.web-session.v1', 'current-session-token-with-more-than-thirty-two-characters');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/data-privacy', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'BACKUP_ARCHIVE_INVALID' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const client = makeClients().system;

    await expect(client.restoreBackup('/tmp/invalid.sapbk')).rejects.toMatchObject({ code: 'BACKUP_ARCHIVE_INVALID' });
    expect(localStorage.getItem('sapilume.web-session.v1')).toBe('current-session-token-with-more-than-thirty-two-characters');
    expect(sessionStorage.getItem('sapilume.restore-completed.v2')).toBeNull();
    expect(client.consumeRestoreCompleted()).toBe('none');
  });
});

describe('vertical clients F1-09 reads', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes an AbortSignal to a projection read so a replaced page request is cancellable', async () => {
    const localStorage = new MemoryStorage();
    localStorage.setItem('sapilume.web-session.v1', 'session-token-abc');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/sources', search: '' },
      localStorage,
      sessionStorage: new MemoryStorage(),
    });
    const controller = new AbortController();
    const request = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    );
    vi.stubGlobal('fetch', request);

    const pending = makeClients().sources.sources({}, controller.signal);
    const settled = pending.catch(() => undefined);
    try {
      await Promise.resolve();
      expect(request).toHaveBeenCalledWith(
        '/api/v1/sources',
        expect.objectContaining({
          headers: { 'x-sapilume-web-session': 'session-token-abc' },
          signal: expect.any(AbortSignal),
        }),
      );
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      controller.abort();
      await settled;
    }
  });
  it('keeps a canonical root in an authenticated request body and cancels its stalled lookup response', async () => {
    const stalled = stalledJsonResponse();
    const request = vi.fn().mockResolvedValue(stalled.response);
    vi.stubGlobal('fetch', request);
    const controller = new AbortController();
    const rootPath = `C:\\${'目录'.repeat(4_096)}`;
    const pending = new DirectoryBindingsClient().directoryBindingByRoot(rootPath, controller.signal);
    const failure = pending.catch((error: unknown) => error);
    try {
      await Promise.resolve();
      await Promise.resolve();
      controller.abort();
      await expect(failure).resolves.toMatchObject({ name: 'AbortError' });
      expect(stalled.cancel).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledExactlyOnceWith(
        '/api/v1/directory-bindings/lookup',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ rootPath }),
          signal: expect.any(AbortSignal),
          headers: expect.objectContaining({ 'content-type': 'application/json', 'x-sapilume-csrf': expect.any(String) }),
        }),
      );
    } finally {
      controller.abort();
      stalled.dispose();
      await failure;
    }
  });
});
