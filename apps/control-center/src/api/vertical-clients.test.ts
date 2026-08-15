import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import { ContextClient } from './context-client';
import { DataLifecycleClient } from './data-lifecycle-client';
import { HiveClient } from './hive-client';
import { SourcesClient } from './sources-client';
import { SystemClient } from './system-client';
import {
  BrowserSessionTransport,
  ApiRequestTimeout,
  classifySessionLoadFailure,
  SessionLoadError,
} from './transport';
import { UserControlClient } from './user-control-client';
import { WorkshopClient } from './workshop-client';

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

class RecordingTransport extends BrowserSessionTransport {
  readonly keys: string[] = [];

  override enqueueCommand<T>(resourceKey: string, _operation: () => Promise<T>): Promise<T> {
    this.keys.push(resourceKey);
    return Promise.resolve(undefined as T);
  }
}

function sessionFixture(): ControlCenterSession {
  return {
    sessionId: 'session-1',
    csrfToken: 'csrf-1',
    installationId: 'installation-1',
    userControl: {
      userId: 'user-1',
      locale: 'en',
      onboardingStep: 'done',
    },
    dataUses: [
      { useKind: 'NEW_CONVERSATION_CAPTURE', generation: 1, grants: [] },
      { useKind: 'CONTEXT_DELIVERY', generation: 1, grants: [] },
      { useKind: 'NEW_FILE_IMPORT', generation: 1, grants: [] },
      { useKind: 'MODEL_PROCESSING', generation: 1, grants: [] },
    ],
    agents: [],
    needsAttention: [],
    diagnostics: {
      coreVersion: '0.0.0',
      pendingJobs: 0,
      failedJobs: 0,
      cognition: {
        pendingOperations: 0,
        processingOperations: 0,
        failedOperations: 0,
        openTails: 0,
        conflictOperations: 0,
        technical: {
          processorVersion: 'f1-automatic-coverage-v1',
          coveredSegments: 0,
          holeSegments: 0,
          lexicalPendingReceipts: 0,
          lexicalFailedReceipts: 0,
          lexicalWatermarkSeq: 0,
          semanticRelations: 0,
        },
      },
      recentActivity: [],
    },
    readModels: {
      sources: { schemaVersion: 1, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 4, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
      workshop: { schemaVersion: 1, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 4, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
      hive: { schemaVersion: 1, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 4, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
      garden: { schemaVersion: 1, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 4, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
    },
    controlCenterAddress: 'http://sapilume-test.localhost:23117/',
  };
}

function makeClients() {
  const transport = new BrowserSessionTransport();
  return {
    context: new ContextClient(transport),
    dataLifecycle: new DataLifecycleClient(transport),
    hive: new HiveClient(transport),
    sources: new SourcesClient(transport),
    system: new SystemClient(transport),
    userControl: new UserControlClient(transport),
    workshop: new WorkshopClient(transport),
  };
}

describe('vertical clients session authentication', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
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

    await makeClients().system.loadSession();

    expect(request).toHaveBeenCalledWith('/api/v1/session/bootstrap', expect.objectContaining({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'one-time-ticket' }),
      signal: expect.any(AbortSignal),
    }));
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

    expect(request).toHaveBeenNthCalledWith(1, '/api/v1/session/bootstrap', expect.objectContaining({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'one-time-ticket' }),
      signal: expect.any(AbortSignal),
    }));
    expect(request).toHaveBeenNthCalledWith(2, '/api/v1/session/bootstrap', expect.objectContaining({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'one-time-ticket' }),
      signal: expect.any(AbortSignal),
    }));
    expect(replaceState).toHaveBeenCalledTimes(1);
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
        new Response(
          JSON.stringify({ error: { code: 'WEB_SESSION_INVALID' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    const failure = await makeClients().system.loadSession().catch((error: unknown) => error);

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
      new Response(
        JSON.stringify({ error: { code: 'WEB_SESSION_BOOTSTRAP_REQUIRED' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);

    const failure = await makeClients().system.loadSession().catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'WEB_SESSION_BOOTSTRAP_REQUIRED', status: 401 });
    expect(request).toHaveBeenCalledWith('/api/v1/session', expect.objectContaining({
      headers: {}, signal: expect.any(AbortSignal),
    }));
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
    let sessionRequests = 0;
    const request = vi.fn((url: string) => {
      if (url === '/api/v1/user-control/locale') {
        return Promise.resolve(new Response(JSON.stringify({
          userControl: { userId: 'user-1', locale: 'zh', onboardingStep: 'done' },
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      sessionRequests += 1;
      if (sessionRequests === 1) return initialLoad;
      return Promise.resolve(new Response(JSON.stringify({ ...sessionFixture(), userControl: {
        ...sessionFixture().userControl,
        locale: 'zh',
      } }), { status: 200, headers: { 'content-type': 'application/json' } }));
    });
    vi.stubGlobal('fetch', request);
    const clients = makeClients();

    const beforeCommand = clients.system.loadSession();
    const localeCommand = clients.userControl.chooseLocale('zh');
    const afterCommand = clients.system.loadSession();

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

  it('serializes only the same command resource and never freezes unrelated work', async () => {
    const transport = new BrowserSessionTransport();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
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

    await unrelated;
    expect(order).toEqual(['first-start', 'other-start']);
    releaseFirst();
    await Promise.all([first, sameResource]);
    expect(order).toEqual(['first-start', 'other-start', 'first-end', 'same-start']);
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
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })));
    const pending = new BrowserSessionTransport().command('/api/v1/cognition-commands', {});
    const observedFailure = pending.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(60_000);

    const failure = await observedFailure;
    expect(failure).toBeInstanceOf(ApiRequestTimeout);
    expect(failure).toMatchObject({
      path: '/api/v1/cognition-commands',
      outcomeMayBeCommitted: true,
    });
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

  it('adopts the regenerated post-restore session before recording local completion', async () => {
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
        ));
    vi.stubGlobal('fetch', request);
    const client = makeClients().system;

    await client.restoreBackup('/tmp/a.sapbk');
    expect(localStorage.getItem('sapilume.web-session.v1')).toContain('restored-session-token');
    expect(sessionStorage.getItem('sapilume.restore-completed.v2')).toBe('1');
    expect(client.consumeRestoreCompleted()).toBe('verified');
    expect(sessionStorage.getItem('sapilume.restore-completed.v2')).toBeNull();
    expect(client.consumeRestoreCompleted()).toBe('none');
    expect(request).toHaveBeenCalledTimes(1);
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
    const request = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    vi.stubGlobal('fetch', request);

    const pending = makeClients().sources.sources({}, controller.signal);
    await Promise.resolve();
    expect(request).toHaveBeenCalledWith('/api/v1/sources', expect.objectContaining({
      headers: { 'x-sapilume-web-session': 'session-token-abc' },
      signal: expect.any(AbortSignal),
    }));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});


describe('vertical clients F1-02 commands', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubWindow() {
    const localStorage = new MemoryStorage();
    localStorage.setItem('sapilume.web-session.v1', 'session-token-abc');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      localStorage,
      sessionStorage: new MemoryStorage(),
    });
    return localStorage;
  }

  it('grants and revokes a scoped data use through the typed route', async () => {
    stubWindow();
    const overviews = {
      dataUses: [
        {
          useKind: 'CONTEXT_DELIVERY',
          generation: 2,
          grants: [
            {
              permissionId: 'grant-1',
              useKind: 'CONTEXT_DELIVERY',
              scope: {
                agent: { mode: 'EXACT', value: 'agent-1' },
                source: { mode: 'ANY' },
                operation: { mode: 'ANY' },
                processingLocation: { mode: 'ANY' },
                provider: { mode: 'ANY' },
                profileGeneration: { mode: 'ANY' },
                binding: { mode: 'ANY' },
                modelRole: { mode: 'ANY' },
                modelPurpose: { mode: 'ANY' },
                destinationFingerprint: { mode: 'ANY' },
              },
              state: 'granted',
              generation: 2,
              retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
              createdAtMs: 1,
              updatedAtMs: 1,
            },
          ],
        },
      ],
    };
    const request = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify(overviews), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    vi.stubGlobal('fetch', request);
    const client = makeClients().dataLifecycle;

    const granted = await client.grantDataUse('CONTEXT_DELIVERY', { agentRegistrationId: 'agent-1' });
    expect(granted[0]?.generation).toBe(2);
    expect(request).toHaveBeenCalledWith(
      '/api/v1/data-use-grants',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          useKind: 'CONTEXT_DELIVERY',
          agent: { mode: 'EXACT', value: 'agent-1' },
          processingLocation: { mode: 'ANY' },
          provider: { mode: 'ANY' },
          profileGeneration: { mode: 'ANY' },
          modelRole: { mode: 'ANY' },
          modelPurpose: { mode: 'ANY' },
          destinationFingerprint: { mode: 'ANY' },
        }),
      }),
    );

    const revoked = await client.revokeDataUse('grant-1');
    expect(revoked).toHaveLength(1);
    expect(request).toHaveBeenLastCalledWith(
      '/api/v1/data-use-grants/revoke',
      expect.objectContaining({ body: JSON.stringify({ permissionId: 'grant-1' }) }),
    );
  });

  it('sends a real multipart import without hand-building the body', async () => {
    stubWindow();
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          outcome: 'COMMITTED',
          sourceId: 'source-1',
          sourceRevisionId: 'revision-1',
          evidenceId: 'evidence-1',
          evidenceSpanId: 'span-1',
          mode: 'IMPORT_ONLY',
          distillationOperationId: null,
          originalSha256: 'sha256:a',
          originalByteLength: 12,
          canonicalSha256: 'sha256:b',
          canonicalByteLength: 9,
          transformCode: 'UTF8_BOM_STRIPPED',
          dataUses: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);
    const client = makeClients().sources;

    const file = new File(['hello 世界'], 'notes.md', { type: 'text/markdown' });
    const result = await client.importSourceFile({
      importRequestId: 'req-1',
      file,
      target: { sourceId: 'source-1', expectedSourceRevisionId: 'revision-0' },
    });
    expect(result.outcome).toBe('COMMITTED');
    const [, init] = request.mock.calls[0] as [string, RequestInit];
    expect(request.mock.calls[0]?.[0]).toBe('/api/v1/sources/files');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect(form.has('projectId')).toBe(false);
    expect(form.get('importRequestId')).toBe('req-1');
    expect(form.get('mode')).toBe('IMPORT_ONLY');
    expect(form.get('sourceId')).toBe('source-1');
    expect(form.get('expectedSourceRevisionId')).toBe('revision-0');
    expect((form.get('file') as File | null)?.name).toBe('notes.md');
    // No manual content-type header: the browser owns the multipart boundary.
    const headers = init.headers as Record<string, string>;
    expect(headers['content-type']).toBeUndefined();
    expect(headers['x-sapilume-web-session']).toBe('session-token-abc');
  });

  it('keeps path identities out of strict Source command bodies', async () => {
    stubWindow();
    const json = (body: unknown) => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const request = vi.fn()
      .mockResolvedValueOnce(json({
        folderId: 'folder-1',
        parentFolderId: null,
        displayName: 'Research',
        folderRevision: 2,
      }))
      .mockResolvedValueOnce(json({
        sourceId: 'source-1',
        displayName: 'Evidence',
        folderId: 'folder-1',
        organizationRevision: 2,
      }))
      .mockResolvedValueOnce(json({
        mode: 'DELETE_SOURCE_KEEP_COGNITION',
        sourceId: 'source-1',
        sourceGeneration: 1,
        cognitionPolicy: 'KEEP_COGNITION',
        provenanceAfterDeletion: 'DEGRADED_OR_MISSING',
        physicalCleanup: 'BACKGROUND',
      }))
      .mockResolvedValueOnce(json({
        sourceId: 'source-1',
        operationId: 'delete-1',
        deletionGeneration: 1,
        sourceGeneration: 1,
        status: 'completed',
        completed: true,
        warningCode: null,
      }));
    vi.stubGlobal('fetch', request);
    const client = makeClients().sources;

    await client.updateSourceFolder({
      folderId: 'folder-1',
      parentFolderId: null,
      displayName: 'Research',
      expectedFolderRevision: 1,
    });
    await client.organizeSource({
      sourceId: 'source-1',
      displayName: 'Evidence',
      folderId: 'folder-1',
      expectedOrganizationRevision: 1,
    });
    await client.sourceDeletePreview({
      sourceId: 'source-1',
      expectedSourceGeneration: 1,
      mode: 'DELETE_SOURCE_KEEP_COGNITION',
    });
    await client.deleteSource({
      sourceId: 'source-1',
      expectedSourceGeneration: 1,
      mode: 'DELETE_SOURCE_KEEP_COGNITION',
    });

    expect(request.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
      ['/api/v1/source-folders/folder-1', {
        parentFolderId: null,
        displayName: 'Research',
        expectedFolderRevision: 1,
      }],
      ['/api/v1/sources/source-1/organization', {
        displayName: 'Evidence',
        folderId: 'folder-1',
        expectedOrganizationRevision: 1,
      }],
      ['/api/v1/sources/source-1/deletion-previews', {
        expectedSourceGeneration: 1,
        mode: 'DELETE_SOURCE_KEEP_COGNITION',
      }],
      ['/api/v1/sources/source-1', {
        expectedSourceGeneration: 1,
        mode: 'DELETE_SOURCE_KEEP_COGNITION',
        confirm: true,
      }],
    ]);
  });

  it('saves configuration with expected revisions and parses refreshed entries', async () => {
    stubWindow();
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          entries: [
            {
              key: 'file.max_size_mib',
              owner: 'source-evidence',
              valueType: 'integer',
              unit: 'MiB',
              scope: 'USER_GLOBAL',
              visibility: 'STANDARD',
              applyMode: 'HOT',
              sensitivity: 'PUBLIC_CONFIG',
              defaultMode: 'FIXED',
              defaultValue: 10,
              hardMinimum: 1,
              hardMaximum: 10,
              savedValue: 5,
              effectiveValue: 5,
              revision: 1,
              updatedAtMs: 10,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);
    const client = makeClients().userControl;

    const entries = await client.changeConfiguration([
      { key: 'file.max_size_mib', value: 5, expectedRevision: 0 },
    ]);
    expect(entries[0]).toMatchObject({ savedValue: 5, effectiveValue: 5, revision: 1 });
    expect(request).toHaveBeenCalledWith(
      '/api/v1/configuration/changes',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          changes: [{ key: 'file.max_size_mib', value: 5, expectedRevision: 0 }],
        }),
      }),
    );
  });

  it('saves the LLM candidate through PUT without echoing the secret in the request result', async () => {
    stubWindow();
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          profile: {
            profileId: 'profile-1',
            role: 'LLM',
            adapterKind: 'OPENAI_COMPATIBLE',
            endpointUrl: 'https://models.example.com/v1/chat/completions',
            modelId: 'qwen3',
            destination: {
              scheme: 'https',
              host: 'models.example.com',
              port: 443,
              basePath: '/v1/chat/completions',
              tls: 'required',
              proxy: 'none',
              redirect: 'deny',
              transport: 'https-fetch/1',
            },
            destinationFingerprint: `sha256:${'d'.repeat(64)}`,
            credentialSet: true,
            credentialFingerprint: 'sha256:abc',
            limits: { kind: 'LLM', inputBudgetTokens: 4096, outputBudgetTokens: 1024, timeoutMs: 30_000 },
            capabilityFingerprint: null,
            state: 'candidate',
            generation: 1,
            verifiedAtMs: null,
            remoteProcessingGrants: null,
            createdAtMs: 1,
            updatedAtMs: 1,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);
    const client = makeClients().userControl;

    const profile = await client.saveLlmModelProfile({
      profileId: 'profile-1',
      expectedGeneration: 1,
      endpointUrl: 'https://models.example.com/v1/chat/completions',
      modelId: 'qwen3',
      credential: { action: 'set', secret: 'sk-secret' },
      inputBudgetTokens: 4096,
      outputBudgetTokens: 1024,
      timeoutMs: 30_000,
    });
    expect(profile.credentialSet).toBe(true);
    const [, init] = request.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toMatchObject({
      profileId: 'profile-1',
      expectedGeneration: 1,
    });
    expect(JSON.stringify(init.body)).toContain('sk-secret');
    expect(JSON.stringify(profile)).not.toContain('sk-secret');
  });

  it('submits a cognition command through the typed route and parses the honest receipt', async () => {
    const localStorage = new MemoryStorage();
    localStorage.setItem('sapilume.web-session.v1', 'session-token-more-than-thirty-two-chars');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage: new MemoryStorage(),
    });
    const request = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          outcome: 'FINAL',
          operationId: 'operation-1',
          commandId: 'command-1',
          finalResult: 'SAVED',
          cognitionId: 'cognition-1',
          detailCode: null,
          userAction: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);
    const client = makeClients().workshop;

    const receipt = await client.submitCognitionCommand({
      operation: 'REMEMBER',
      commandText: '记住这个',
      exactQuote: 'marker',
      idempotencyKey: 'key-1',
    });

    expect(receipt).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED', cognitionId: 'cognition-1' });
    const [path, init] = request.mock.calls[0] as [string, RequestInit];
    expect(path).toBe('/api/v1/cognition-commands');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      operation: 'REMEMBER',
      commandText: '记住这个',
      evidenceRefs: null,
      exactQuote: 'marker',
      cognitionId: null,
      expectedRevisionId: null,
      idempotencyKey: 'key-1',
    });
  });

  it('recovers a pending cognition command through its idempotent receipt', async () => {
    const localStorage = new MemoryStorage();
    localStorage.setItem('sapilume.web-session.v1', 'session-token-more-than-thirty-two-chars');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage: new MemoryStorage(),
    });
    const request = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          outcome: 'PROCESSING',
          operationId: 'operation-1',
          commandId: 'command-1',
          finalResult: null,
          cognitionId: null,
          detailCode: null,
          userAction: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);
    const status = await makeClients().workshop.cognitionCommandReceipt('key-1');

    expect(status).toMatchObject({ outcome: 'PROCESSING', operationId: 'operation-1' });
    expect(request).toHaveBeenCalledWith(
      '/api/v1/cognition-command-receipts/key-1',
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-sapilume-web-session': 'session-token-more-than-thirty-two-chars',
        }),
      }),
    );
  });

  it('reads the next Workshop artifact page through the typed cursor route', async () => {
    const localStorage = new MemoryStorage();
    localStorage.setItem('sapilume.web-session.v1', 'session-token-more-than-thirty-two-chars');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage: new MemoryStorage(),
    });
    const request = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      operationId: 'operation-1',
      trigger: {
        triggerId: 'trigger-1',
        triggerKind: 'EXPLICIT_COMMAND',
        sourceId: null,
        sourceRevisionId: null,
        createdAtMs: 1,
        requestIdFingerprint: null,
      },
      operation: {
        kind: 'EXPLICIT_COMMAND',
        state: 'completed',
        attempt: 1,
        createdAtMs: 1,
        startedAtMs: 1,
        finishedAtMs: 2,
        deadlineMs: null,
        terminalReasonCode: null,
      },
      failure: null,
      artifacts: [],
      nextCursor: null,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', request);

    const detail = await makeClients().workshop.cognitionOperationDetail(
      'operation-1',
      { cursor: 'cursor-1', limit: 5 },
    );

    expect(detail.artifacts).toEqual([]);
    expect(request).toHaveBeenCalledWith(
      '/api/v1/cognition-operations/operation-1?cursor=cursor-1&limit=5',
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-sapilume-web-session': 'session-token-more-than-thirty-two-chars',
        }),
      }),
    );
  });

  it('reads and mutates Cognition organization through bounded typed routes', async () => {
    const localStorage = new MemoryStorage();
    localStorage.setItem('sapilume.web-session.v1', 'session-token-more-than-thirty-two-chars');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage: new MemoryStorage(),
    });
    const organization = {
      cognitionId: 'cognition-1',
      topics: [],
      collections: [],
      deliveryExceptions: [],
      nextCursor: null,
    };
    const request = vi.fn().mockImplementation(() => Promise.resolve(new Response(
      JSON.stringify(organization),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    vi.stubGlobal('fetch', request);
    const client = makeClients().workshop;

    await client.cognitionOrganization('cognition-1');
    await client.cognitionOrganization('cognition-1', { cursor: 'cursor-1', limit: 25 });
    await client.createTopic('cognition-1', 'Systems', 'topic-request-1');
    await client.removeCollection('cognition-1', 'collection-1');
    await client.setDeliveryException('cognition-1', 'agent-1', 'DENY');

    expect(request.mock.calls.map(([path, init]) => [
      path,
      (init as RequestInit).method ?? 'GET',
      (init as RequestInit).body,
    ])).toEqual([
      ['/api/v1/cognitions/cognition-1/organization', 'GET', undefined],
      ['/api/v1/cognitions/cognition-1/organization?cursor=cursor-1&limit=25', 'GET', undefined],
      ['/api/v1/cognitions/cognition-1/topics', 'POST', JSON.stringify({
        displayName: 'Systems',
        idempotencyKey: 'topic-request-1',
      })],
      ['/api/v1/cognitions/cognition-1/collections/collection-1', 'DELETE', JSON.stringify({})],
      [
        '/api/v1/cognitions/cognition-1/delivery-exceptions/agent-1',
        'PATCH',
        JSON.stringify({ decision: 'DENY' }),
      ],
    ]);
  });

  it('surfaces a failed cognition command as a typed command error', async () => {
    const localStorage = new MemoryStorage();
    localStorage.setItem('sapilume.web-session.v1', 'session-token-more-than-thirty-two-chars');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage: new MemoryStorage(),
    });
    const request = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'COGNITION_COMMAND_INVALID' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', request);
    const client = makeClients().workshop;

    await expect(
      client.submitCognitionCommand({
        operation: 'REMEMBER',
        commandText: 'x',
        idempotencyKey: 'key-2',
      }),
    ).rejects.toMatchObject({ code: 'COGNITION_COMMAND_INVALID', status: 400 });
  });

  it('requests one frozen-pack decision with the exact cognition revision identity', async () => {
    const localStorage = new MemoryStorage();
    localStorage.setItem('sapilume.web-session.v1', 'session-token-more-than-thirty-two-chars');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage: new MemoryStorage(),
    });
    const request = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          packId: 'pack-1',
          packIdentity: 'pack-identity-1',
          runId: 'run-1',
          nativeTurnId: 'turn-1',
          evaluatedAtMs: 1_700_000_000_000,
          status: 'FROZEN',
          truncated: false,
          retrievalTrace: {
            evaluatedAtMs: 1_700_000_000_000,
            cognitionWatermark: '7',
            contextWatermark: 1,
            eligibleCount: 1,
            lexicalCandidateCount: 1,
            vectorCandidateCount: 0,
            vectorState: 'DISABLED_INDEX',
          },
          decisions: [{
            cognitionId: 'cognition-1',
            cognitiveRevisionId: 'revision-1',
            outcome: 'EXCLUDED',
            reasonCodes: ['EXCLUDED_LOW_RELEVANCE'],
            item: null,
          }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);

    const explanation = await makeClients().context.contextPackExplanation(
      'pack-1',
      'cognition-1',
    );

    expect(explanation).toMatchObject({
      status: 'FROZEN',
      packIdentity: 'pack-identity-1',
      nativeTurnId: 'turn-1',
    });
    expect(request).toHaveBeenCalledWith(
      '/api/v1/context-packs/pack-1/explanation?cognitionId=cognition-1',
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-sapilume-web-session': 'session-token-more-than-thirty-two-chars',
        }),
      }),
    );
  });
});
