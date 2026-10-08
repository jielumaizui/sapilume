import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStorage, makeClients } from '../test-support/vertical-client-fixture';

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
    expect(request).toHaveBeenLastCalledWith('/api/v1/data-use-grants/revoke', expect.objectContaining({ body: JSON.stringify({ permissionId: 'grant-1' }) }));
  });

  it('reads revoked data-use history through a bounded cursor page', async () => {
    stubWindow();
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          grants: [
            {
              permissionId: 'revoked-1',
              useKind: 'NEW_CONVERSATION_CAPTURE',
              scope: {
                agent: { mode: 'ANY' },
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
              state: 'revoked',
              generation: 2,
              retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
              createdAtMs: 1,
              updatedAtMs: 2,
            },
          ],
          nextCursor: 'cursor-2',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);

    const result = await makeClients().dataLifecycle.dataUseGrantHistory('cursor-1');

    expect(result).toMatchObject({ grants: [{ permissionId: 'revoked-1' }], nextCursor: 'cursor-2' });
    expect(request).toHaveBeenCalledWith(
      '/api/v1/data-use-grants/history?cursor=cursor-1',
      expect.objectContaining({ headers: { 'x-sapilume-web-session': 'session-token-abc' } }),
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
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        json({
          folderId: 'folder-1',
          parentFolderId: null,
          displayName: 'Research',
          folderRevision: 2,
        }),
      )
      .mockResolvedValueOnce(
        json({
          deleted: true,
          reparentedFolders: [
            {
              folderId: 'child-1',
              parentFolderId: null,
              displayName: 'Child',
              folderRevision: 2,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        json({
          sourceId: 'source-1',
          displayName: 'Evidence',
          folderId: 'folder-1',
          organizationRevision: 2,
        }),
      )
      .mockResolvedValueOnce(
        json({
          mode: 'DELETE_SOURCE_KEEP_COGNITION',
          sourceId: 'source-1',
          sourceGeneration: 1,
          cognitionPolicy: 'KEEP_COGNITION',
          provenanceAfterDeletion: 'DEGRADED_OR_MISSING',
          physicalCleanup: 'BACKGROUND',
        }),
      )
      .mockResolvedValueOnce(
        json({
          sourceId: 'source-1',
          operationId: 'delete-1',
          deletionGeneration: 1,
          sourceGeneration: 1,
          status: 'completed',
          completed: true,
          warningCode: null,
        }),
      );
    vi.stubGlobal('fetch', request);
    const client = makeClients().sources;

    await client.updateSourceFolder({
      folderId: 'folder-1',
      parentFolderId: null,
      displayName: 'Research',
      expectedFolderRevision: 1,
    });
    await expect(client.deleteSourceFolder({ folderId: 'folder-1', expectedFolderRevision: 2 })).resolves.toEqual({
      deleted: true,
      reparentedFolders: [{ folderId: 'child-1', parentFolderId: null, displayName: 'Child', folderRevision: 2 }],
    });
    await client.organizeSource({
      sourceId: 'source-1',
      displayName: 'Evidence',
      folderId: 'folder-1',
      expectedOrganizationRevision: 1,
    });
    const deletePreviewController = new AbortController();
    await client.sourceDeletePreview(
      {
        sourceId: 'source-1',
        expectedSourceGeneration: 1,
        mode: 'DELETE_SOURCE_KEEP_COGNITION',
      },
      deletePreviewController.signal,
    );
    await client.deleteSource({
      sourceId: 'source-1',
      expectedSourceGeneration: 1,
      mode: 'DELETE_SOURCE_KEEP_COGNITION',
    });

    expect(request.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
      [
        '/api/v1/source-folders/folder-1',
        {
          parentFolderId: null,
          displayName: 'Research',
          expectedFolderRevision: 1,
        },
      ],
      [
        '/api/v1/source-folders/folder-1',
        {
          expectedFolderRevision: 2,
        },
      ],
      [
        '/api/v1/sources/source-1/organization',
        {
          displayName: 'Evidence',
          folderId: 'folder-1',
          expectedOrganizationRevision: 1,
        },
      ],
      [
        '/api/v1/sources/source-1/deletion-previews',
        {
          expectedSourceGeneration: 1,
          mode: 'DELETE_SOURCE_KEEP_COGNITION',
        },
      ],
      [
        '/api/v1/sources/source-1',
        {
          expectedSourceGeneration: 1,
          mode: 'DELETE_SOURCE_KEEP_COGNITION',
          confirm: true,
        },
      ],
    ]);
    expect(request.mock.calls[3]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    let rejectPreview: ((reason: Error) => void) | undefined;
    request.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (!(signal instanceof AbortSignal)) throw new Error('source deletion preview items omitted their bounded signal');
          rejectPreview = reject;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const deletePreviewItemsController = new AbortController();
    const previewItems = client.sourceDeletePreviewItems({ previewId: 'preview-1', afterOrdinal: 4 }, deletePreviewItemsController.signal);
    const observedPreview = Promise.allSettled([previewItems]);
    try {
      const [previewItemsUrl, previewItemsInit] = request.mock.calls.at(-1) as [string, RequestInit];
      expect(previewItemsUrl).toBe('/api/v1/source-deletion-previews/preview-1/items?afterOrdinal=4&limit=100');
      expect(previewItemsInit.signal).toBeInstanceOf(AbortSignal);
      deletePreviewItemsController.abort(new Error('source deletion preview items replaced'));
      expect(previewItemsInit.signal?.aborted).toBe(true);
      await expect(observedPreview).resolves.toEqual([
        { status: 'rejected', reason: expect.objectContaining({ message: 'source deletion preview items replaced' }) },
      ]);
    } finally {
      deletePreviewItemsController.abort();
      rejectPreview?.(new Error('preview fixture closed'));
      await observedPreview;
    }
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

    const entries = await client.changeConfiguration([{ key: 'file.max_size_mib', value: 5, expectedRevision: 0 }]);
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
    const client = makeClients().modelProfiles;

    const profile = await client.saveModelProfile({
      role: 'LLM',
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

  it('forwards vector status cancellation through the typed read boundary', async () => {
    stubWindow();
    let rejectRequest: ((reason: Error) => void) | undefined;
    const request = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (!(signal instanceof AbortSignal)) throw new Error('vector status request omitted its bounded signal');
          rejectRequest = reject;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    vi.stubGlobal('fetch', request);
    const controller = new AbortController();

    const result = makeClients().modelProfiles.vectorIndexStatus(controller.signal);
    const observed = Promise.allSettled([result]);
    try {
      await Promise.resolve();
      const [, init] = request.mock.calls[0] as [string, RequestInit];
      expect(init.signal).toBeInstanceOf(AbortSignal);
      controller.abort(new Error('replaced vector status read'));
      expect(init.signal?.aborted).toBe(true);
      await expect(observed).resolves.toEqual([{ status: 'rejected', reason: expect.objectContaining({ message: 'replaced vector status read' }) }]);
    } finally {
      controller.abort();
      rejectRequest?.(new Error('vector status fixture closed'));
      await observed;
    }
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

  it('submits standard extraction through the same cognition command route with its exact purpose', async () => {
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
          operationId: 'operation-extraction-1',
          commandId: 'command-extraction-1',
          finalResult: null,
          cognitionId: null,
          detailCode: null,
          userAction: null,
        }),
        { status: 202, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);

    await makeClients().workshop.submitCognitionCommand({
      operation: 'DISTILL',
      commandText: 'Extract a structured judgment standard from these exact spans.',
      evidenceRefs: ['span-1', 'span-2', 'span-3'],
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
      idempotencyKey: 'extraction-key-1',
    });

    const [, init] = request.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({
      operation: 'DISTILL',
      evidenceRefs: ['span-1', 'span-2', 'span-3'],
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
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
    const request = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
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
            kind: 'INTERPRETATION',
            state: 'completed',
            attempt: 1,
            interpretationRounds: 1,
            effectiveMaxRounds: 3,
            unknownAttemptCount: 0,
            guidanceAssetId: null,
            policyEvaluationId: null,
            createdAtMs: 1,
            startedAtMs: 1,
            finishedAtMs: 2,
            deadlineMs: null,
            terminalReasonCode: null,
          },
          failure: null,
          artifacts: [],
          nextCursor: null,
          judgmentStandard: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);

    const detail = await makeClients().workshop.cognitionOperationDetail('operation-1', {
      cursor: 'cursor-1',
      limit: 5,
    });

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
    const request = vi
      .fn()
      .mockImplementation(() => Promise.resolve(new Response(JSON.stringify(organization), { status: 200, headers: { 'content-type': 'application/json' } })));
    vi.stubGlobal('fetch', request);
    const client = makeClients().workshop;

    await client.cognitionOrganization('cognition-1');
    await client.cognitionOrganization('cognition-1', { cursor: 'cursor-1', limit: 25 });
    await client.createTopic('cognition-1', 'Systems', 'topic-request-1');
    await client.removeCollection('cognition-1', 'collection-1');
    await client.setDeliveryException('cognition-1', 'agent-1', 'DENY');

    expect(request.mock.calls.map(([path, init]) => [path, (init as RequestInit).method ?? 'GET', (init as RequestInit).body])).toEqual([
      ['/api/v1/cognitions/cognition-1/organization', 'GET', undefined],
      ['/api/v1/cognitions/cognition-1/organization?cursor=cursor-1&limit=25', 'GET', undefined],
      [
        '/api/v1/cognitions/cognition-1/topics',
        'POST',
        JSON.stringify({
          displayName: 'Systems',
          idempotencyKey: 'topic-request-1',
        }),
      ],
      ['/api/v1/cognitions/cognition-1/collections/collection-1', 'DELETE', undefined],
      ['/api/v1/cognitions/cognition-1/delivery-exceptions/agent-1', 'PATCH', JSON.stringify({ decision: 'DENY' })],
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
          consumerKind: 'AGENT_RUN',
          commandId: null,
          problemId: null,
          executionId: null,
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
            eligibilityDigest: '0'.repeat(64),
            deletionGeneration: 0,
            rejectionCounts: {
              DELIVERY_DENIED: 0,
              INFLUENCE_NOT_RETRIEVAL: 0,
              NOT_YET_EFFECTIVE: 0,
              TEMPORALLY_EXPIRED: 0,
            },
            eligibleCount: 1,
            lexicalCandidateCount: 1,
            lexicalState: 'USED',
            vectorCandidateCount: 0,
            vectorState: 'DISABLED_INDEX',
            vectorReceipt: null,
            relationCandidateCount: 0,
            relationState: 'NOT_USED_NO_MATCHES',
            rerankCandidateCount: 0,
            rerankState: 'DISABLED_PROFILE',
            rerankReceipt: null,
          },
          evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'PROFILE_UNAVAILABLE' },
          selectedDecision: {
            cognitionId: 'cognition-1',
            cognitiveRevisionId: 'revision-1',
            outcome: 'EXCLUDED',
            reasonCodes: ['EXCLUDED_LOW_RELEVANCE'],
            item: null,
          },
          decisions: [
            {
              cognitionId: 'cognition-1',
              cognitiveRevisionId: 'revision-1',
              outcome: 'EXCLUDED',
              reasonCodes: ['EXCLUDED_LOW_RELEVANCE'],
              item: null,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);
    const explanation = await makeClients().context.contextPackExplanation('pack-1', 'cognition-1');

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
