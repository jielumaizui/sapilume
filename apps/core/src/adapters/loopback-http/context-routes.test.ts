import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as requestHttp } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { type RunningCore, startCore } from '../../composition/root.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort, loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import type { ModelTransport } from '../remote-model/openai-compatible-transport.js';

const running: RunningCore[] = [];
const tempDirectories: string[] = [];
const closeRequests: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  const failures: unknown[] = [];
  for (const closeRequest of closeRequests.splice(0)) {
    try {
      await closeRequest();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const core of running.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const directory of tempDirectories.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Context HTTP fixture cleanup failed');
});

const modelTransport: ModelTransport = async (_url, init) => {
  const body = JSON.parse(init.body) as {
    model: string;
    messages: Array<{ content: string }>;
    response_format: { json_schema: { name: string } };
  };
  const isEvidenceAnswer = body.response_format.json_schema.name === 'sapilume_evidence_answer';
  const output = isEvidenceAnswer
    ? (() => {
        const request = JSON.parse(body.messages[1]!.content) as {
          question: string;
          evidence: Array<{ alias: string; quote: string }>;
        };
        return request.question.includes('not stated')
          ? { kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE' }
          : {
              kind: 'ANSWER',
              claims: [{ text: request.evidence[0]!.quote, citations: [request.evidence[0]!.alias] }],
            };
      })()
    : {
        interpretations: [
          {
            statement: 'The synthetic orchard has exactly three trees.',
            type: 'OperationalLearning',
            targetSpanIds: ['smoke-span-1'],
            sourceRevisionIds: ['smoke-revision-1'],
            applicability: {
              summary: 'orchard work',
              activities: ['orchard care'],
              objects: ['orchard'],
              toolsTechnologies: [],
              environments: [],
              audiences: [],
            },
            allowedInfluence: ['RETRIEVAL', 'REASONING'],
            temporalValidity: { kind: 'STANDING' },
            assertionStatus: 'AUTO_DERIVED',
            confidence: 0.9,
            rationaleSummary: 'Directly supported by the cited span.',
            relations: [],
          },
        ],
      };
  return new Response(
    JSON.stringify({
      model: body.model,
      system_fingerprint: 'synthetic-artifact-a',
      choices: [{ message: { content: JSON.stringify(isEvidenceAnswer ? { result: output } : output) } }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
};

async function fixture(transport: ModelTransport = modelTransport) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-evidence-answer-http-'));
  tempDirectories.push(dataDir);
  const uiDir = join(dataDir, 'ui');
  mkdirSync(join(uiDir, 'assets'), { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const core = await startCore({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
    modelTransport: transport,
  });
  running.push(core);
  const profile = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    modelId: 'answer-model-1',
    credential: { action: 'clear' },
    limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
  });
  await core.stack.modelProfiles.smokeModelProfile({
    role: 'LLM',
    profileId: profile.profileId,
    expectedGeneration: profile.generation,
  });
  await core.stack.modelProfiles.activateModelProfile({
    role: 'LLM',
    profileId: profile.profileId,
    expectedGeneration: profile.generation,
  });
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('missing browser ticket');
  const bootstrap = await http({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  const session = JSON.parse(bootstrap.body) as { sessionToken: string; csrfToken: string };
  const readHeaders = {
    host: canonical.host,
    origin: canonical.origin,
    'x-sapilume-web-session': session.sessionToken,
  };
  return {
    core,
    readHeaders,
    commandHeaders: {
      ...readHeaders,
      'content-type': 'application/json',
      'x-sapilume-csrf': session.csrfToken,
    },
  };
}

describe('Evidence Answer qualification routes', () => {
  it('propagates a disconnected HTTP request into the active qualification model call', async () => {
    let waitForAbort = false;
    let activeSignal: AbortSignal | undefined;
    const transport: ModelTransport = async (url, init) => {
      if (!waitForAbort) return modelTransport(url, init);
      activeSignal = init.signal;
      return new Promise<Response>((_resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () => {
            reject(new DOMException('aborted', 'AbortError'));
          },
          { once: true },
        );
      });
    };
    const { core, commandHeaders } = await fixture(transport);
    waitForAbort = true;
    const request = requestHttp({
      host: '127.0.0.1',
      port: core.port,
      path: '/api/v1/evidence-answer/qualification',
      method: 'POST',
      headers: commandHeaders,
    });
    const requestClosed = new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ECONNRESET') finish(error);
      };
      const onClose = () => finish();
      const finish = (error?: Error) => {
        clearTimeout(timer);
        request.off('error', onError);
        request.off('close', onClose);
        if (error === undefined) resolve();
        else reject(error);
      };
      const timer = setTimeout(() => finish(new Error('qualification request did not close')), 2_000);
      request.once('error', onError);
      request.once('close', onClose);
    });
    void requestClosed.catch(() => undefined);
    if (process.platform === 'win32') {
      closeRequests.push(async () => {
        request.destroy();
        await requestClosed;
      });
    }
    try {
      request.end(JSON.stringify({ modelIdentityKind: 'IMMUTABLE_REVISION' }));
      await vi.waitFor(() => expect(activeSignal).toBeDefined());
      request.destroy();

      await vi.waitFor(() => expect(activeSignal?.aborted).toBe(true));
      await requestClosed;
    } finally {
      request.destroy();
      await Promise.allSettled([requestClosed]);
    }
  });

  it('keeps authentication, CSRF and synthetic qualification on the real composition path', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const unauthorized = await http({
      port: core.port,
      path: '/api/v1/evidence-answer/qualification',
      headers: { host: readHeaders.host },
    });
    expect(unauthorized.status).toBe(401);

    const before = await http({
      port: core.port,
      path: '/api/v1/evidence-answer/qualification',
      headers: readHeaders,
    });
    expect(JSON.parse(before.body)).toMatchObject({
      state: 'UNQUALIFIED',
      qualifiedModes: 0,
      executableModes: 3,
    });

    const missingCsrf = await http({
      port: core.port,
      path: '/api/v1/evidence-answer/qualification',
      method: 'POST',
      headers: { ...readHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ modelIdentityKind: 'IMMUTABLE_REVISION' }),
    });
    expect(missingCsrf.status).toBe(403);

    const qualified = await http({
      port: core.port,
      path: '/api/v1/evidence-answer/qualification',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ modelIdentityKind: 'IMMUTABLE_REVISION' }),
    });
    expect(qualified.status).toBe(200);
    expect(JSON.parse(qualified.body)).toEqual({
      state: 'QUALIFIED',
      qualifiedModes: 3,
      executableModes: 3,
      modelIdentityKind: 'IMMUTABLE_REVISION',
      expiresAtMs: null,
    });

    const search = await http({
      port: core.port,
      path: '/api/v1/search?q=orchard',
      headers: readHeaders,
    });
    expect(search.status).toBe(200);
    expect(JSON.parse(search.body)).toMatchObject({
      groups: { cognitions: [], sources: [], workshopArtifacts: [] },
      evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'NO_EVIDENCE' },
    });

    const punctuationOnly = await http({
      port: core.port,
      path: '/api/v1/search?q=%21%21%21',
      headers: readHeaders,
    });
    expect(punctuationOnly.status).toBe(200);
    expect(JSON.parse(punctuationOnly.body)).toMatchObject({
      cognitionRetrieval: { state: 'UNAVAILABLE', trace: null },
      evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUESTION_UNAVAILABLE' },
    });
  });
});
