import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import type { ModelTransport } from '../../apps/core/src/adapters/cognition-model/cognition-json-adapter.js';
import type { PublicWebTransport, PublicWebTransportRequest } from '../../apps/core/src/adapters/external-search/public-web-transport.js';
import { openControlCenter } from '../../apps/core/src/composition/control-center-launcher.js';
import type { coreRuntimePlatformPolicyFor } from '../../apps/core/src/composition/core-runtime-platform-policy.js';
import type { RunningCore } from '../../apps/core/src/composition/root.js';
import { exactDataUseScope } from '../../apps/core/src/modules/data-lifecycle/data-lifecycle-contract.js';
import { loopbackHttp } from '../../apps/core/src/test-support/core-start-fixture.js';
import { judgmentHttpPayload, startJudgmentHttpFixture } from '../../apps/core/src/test-support/judgment-http-fixture.js';
import { expectLayoutIntegrity } from './layout-audit';

const productionPlatformPolicy = (await import('../../apps/core/dist/composition/core-runtime-platform-policy.js'))
  .coreRuntimePlatformPolicyFor as unknown as typeof coreRuntimePlatformPolicyFor;
const roots: string[] = [],
  cores: RunningCore[] = [];
test.afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of cores.splice(0).reverse())
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  for (const root of roots.splice(0).reverse())
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  if (failures.length > 0) throw new AggregateError(failures, 'external authorization copy cleanup failed');
});

const copy = {
  zh: {
    labels: ['外部证据检索请求', '公开网页抓取'],
    descriptions: ['向已配置的指定检索服务发送经确认的公开查询。', '读取通过安全校验的公开结果正文；需要独立抓取授权，并受保留规则约束。'],
    hint: '检索与抓取使用各自的用途授权，通过外部检索授权设置管理。配置服务不等于授权；已有授权可在此撤销。',
  },
  en: {
    labels: ['External evidence search requests', 'Public web fetching'],
    descriptions: [
      'Send approved public queries to the configured, named search provider.',
      'Read public result bodies after safety checks, with a separate fetch grant and retention limits.',
    ],
    hint: 'Search and fetching use separate purpose grants managed in external search settings. Provider setup is not authorization; revoke grants here.',
  },
} as const;
const purposes = ['EXTERNAL_SEARCH_QUERY', 'EXTERNAL_PUBLIC_FETCH'] as const;
type State = 'UNCONFIGURED' | 'UNAUTHORIZED' | 'AUTHORIZED' | 'REVOKED';

function syntheticTransports() {
  const calls: PublicWebTransportRequest[] = [];
  const modelCalls: string[] = [];
  const transport: PublicWebTransport = {
    async request(input) {
      calls.push(input);
      const respond = (statusCode: number, contentType: string, text: string, extra: Record<string, string> = {}) => ({
        outcome: 'RESPONSE' as const,
        response: { statusCode, headers: { 'content-type': contentType, ...extra }, body: Buffer.from(text), url: input.url, peerAddress: '8.8.8.8' },
      });
      if (input.method === 'GET' && input.url === 'https://api.tavily.com/usage')
        return respond(
          200,
          'application/json',
          JSON.stringify({ key: { usage: 0, limit: 1000 }, account: { current_plan: 'Researcher', plan_usage: 0, plan_limit: 1000 } }),
        );
      if (input.method === 'POST' && input.url === 'https://api.tavily.com/search')
        return respond(
          200,
          'application/json',
          JSON.stringify({ results: [{ title: 'Public maintenance report', url: 'https://evidence.example/report', content: 'Provider metadata only' }] }),
        );
      if (input.method === 'GET' && input.url === 'https://evidence.example/robots.txt') return respond(404, 'text/plain', '');
      if (input.method === 'GET' && input.url === 'https://evidence.example/report')
        return respond(200, 'text/plain', 'Readable public maintenance evidence.\n\nSecond exact paragraph.', {
          link: '<https://creativecommons.org/publicdomain/zero/1.0/>; rel="license"',
        });
      throw new Error(`UNEXPECTED_SYNTHETIC_PUBLIC_REQUEST:${input.method}:${input.url}`);
    },
  };
  const modelTransport: ModelTransport = async (_url, init) => {
    const body = JSON.parse(init.body) as { model: string; response_format: { json_schema: { name: string } }; messages: Array<{ content: string }> };
    modelCalls.push(body.response_format.json_schema.name);
    expect(body.response_format.json_schema.name).toBe('sapilume_external_evidence_relevance');
    const request = JSON.parse(body.messages[1]!.content) as { spans: Array<{ evidenceSpanId: string }> };
    return new Response(
      JSON.stringify({
        model: body.model,
        usage: { prompt_tokens: 180, completion_tokens: 40 },
        choices: [
          {
            message: {
              content: JSON.stringify({
                candidates: request.spans.map((span) => ({ evidenceSpanId: span.evidenceSpanId, relation: 'SUPPORTS', coverage: 'COMPLETE' })),
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  return { transport, modelTransport, calls, modelCalls };
}

async function fixture(page: Page, locale: 'zh' | 'en', state: State) {
  const synthetic = syntheticTransports();
  const f = await startJudgmentHttpFixture(
    roots,
    cores,
    synthetic.transport,
    synthetic.modelTransport,
    fileURLToPath(new URL('../../apps/control-center/dist/', import.meta.url)),
    undefined,
    productionPlatformPolicy(process.platform === 'win32' ? 'windows' : 'macos'),
  );
  f.core.stack.userControl.acknowledgeBookmark();
  f.core.stack.userControl.completeOnboarding(locale);
  await page.context().route('**/*', (route) => (new URL(route.request().url()).origin === new URL(f.core.url).origin ? route.continue() : route.abort()));
  const post = async <T>(path: string, body: unknown) => {
    const response = await loopbackHttp({ port: f.core.port, path, method: 'POST', headers: f.commandHeaders, body: JSON.stringify(body) });
    return { status: response.status, body: JSON.parse(response.body) as T };
  };
  const ok = async <T>(path: string, body: unknown): Promise<T> => {
    const response = await post<T>(path, body);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body;
  };
  const read = async <T>(path: string): Promise<T> => {
    const response = await loopbackHttp({ port: f.core.port, path, method: 'GET', headers: f.readHeaders });
    expect(response.status, response.body).toBe(200);
    return JSON.parse(response.body) as T;
  };
  await ok('/api/v1/p5/settings', {
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    automaticSearchEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
    expectedAutomaticSearchRevision: 0,
  });
  const standard = (
    await ok<{ standard: { cognitionId: string; revisionId: string } }>('/api/v1/cognition/judgment-standards', {
      commandId: randomUUID(),
      normativeText: 'I check maintenance evidence before choosing a production dependency.',
      payload: {
        ...judgmentHttpPayload,
        evidenceRequirements: judgmentHttpPayload.evidenceRequirements.map((requirement) => ({ ...requirement, acceptableSourceKindIds: ['WEB'] })),
      },
      temporalValidity: { kind: 'STANDING' },
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    })
  ).standard;
  if (state !== 'UNCONFIGURED') {
    const profile = await ok<{ generation: number; destinationFingerprint: string }>('/api/v1/p5/external-search/profile', {
      expectedGeneration: 0,
      enabled: true,
      fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      resultHostAllowlist: [],
      credentialSlots: [{ ordinal: 1, quotaPoolRef: 'default', credential: { action: 'set', secret: 'tvly-synthetic-copy-matrix-0000001' } }],
    });
    await ok('/api/v1/p5/external-search/profile/allowance/refresh', { expectedGeneration: profile.generation });
    if (state === 'AUTHORIZED' || state === 'REVOKED') await authorize(f.core, ok, read, profile.destinationFingerprint, state);
  }
  const open = async () => {
    const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
    const url = new URL(opened.openUrl);
    url.pathname = '/data-privacy';
    await page.goto(url.href);
  };
  return { ...f, ...synthetic, post, ok, read, open, standard };
}

async function authorize(
  core: RunningCore,
  ok: <T>(path: string, body: unknown) => Promise<T>,
  read: <T>(path: string) => Promise<T>,
  destination: string,
  state: 'AUTHORIZED' | 'REVOKED',
) {
  const model = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    modelId: 'synthetic-copy-relevance',
    credential: { action: 'clear' },
    limits: { kind: 'LLM', inputBudgetTokens: 8192, outputBudgetTokens: 1024, timeoutMs: 5000 },
  });
  core.stack.userControl.markCognitionModelProfileVerified({
    profileId: model.profileId,
    expectedGeneration: model.generation,
    smokedAtMs: Date.now(),
    capabilityFingerprint: `sha256:${'0'.repeat(64)}`,
  });
  await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: model.profileId, expectedGeneration: model.generation });
  core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: model.profileId,
      profileGeneration: model.generation,
      modelRole: 'LLM',
      modelPurpose: 'EXTERNAL_EVIDENCE_RELEVANCE',
      destinationFingerprint: model.destinationFingerprint,
    }),
  });
  const p = await read<{
    authorizationGeneration: number;
    p5Revision: number;
    automaticSearchRevision: number;
    profileGeneration: number;
    dataPermissionGeneration: number;
    deletionGeneration: number;
    restoreEpoch: number;
  }>('/api/v1/p5/external-search/authorization/preconditions');
  const granted = await ok<{ generation: number; searchPermissionId: string; fetchPermissionId: string }>('/api/v1/p5/external-search/authorization', {
    commandId: randomUUID(),
    approvalText: 'Allow public evidence queries and independently scoped page fetching with seven-day excerpts.',
    scope: {
      allowedGapTargetKinds: ['USER_REQUEST'],
      queryPayloadClass: 'PUBLIC_ABSTRACTED_GAP_V1',
      allowRawUserTerms: false,
      providerApiDestinationFingerprint: destination,
      resultFetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      hostAllowlist: [],
      allowedMediaTypes: ['text/plain'],
      maxRepresentationBytes: 100000,
      retentionPolicy: { kind: 'EXCERPT', maxDurationDays: 7 },
      validUntilMs: null,
    },
    expectedAuthorizationGeneration: p.authorizationGeneration,
    expectedP5Revision: p.p5Revision,
    expectedAutomaticSearchRevision: p.automaticSearchRevision,
    expectedProfileGeneration: p.profileGeneration,
    expectedDataPermissionGeneration: p.dataPermissionGeneration,
    expectedDeletionGeneration: p.deletionGeneration,
    expectedRestoreEpoch: p.restoreEpoch,
  });
  expect(granted.searchPermissionId).not.toBe(granted.fetchPermissionId);
  if (state === 'REVOKED') await ok('/api/v1/p5/external-search/authorization/revoke', { expectedGeneration: granted.generation });
  for (const id of [granted.searchPermissionId, granted.fetchPermissionId])
    expect(core.stack.dataLifecycle.dataUseGrant(id)?.state).toBe(state === 'REVOKED' ? 'revoked' : 'granted');
}

for (const locale of ['zh', 'en'] as const)
  for (const state of ['UNCONFIGURED', 'UNAUTHORIZED', 'AUTHORIZED', 'REVOKED'] as const) {
    test(`${locale} ${state} search and fetch disclosure matches the canonical grants and synthetic sends`, async ({ page }) => {
      test.setTimeout(90_000);
      const f = await fixture(page, locale, state);
      const callCount = f.calls.length;
      await f.open();
      for (const [index, label] of copy[locale].labels.entries()) {
        const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: label, exact: true }) });
        await expect(card.getByRole('heading', { name: label, exact: true })).toBeVisible();
        const text = await card.innerText();
        // Collect both copy counterexamples while still exercising the real owner in every state.
        expect.soft(text).not.toMatch(/当前阶段不会联网|no network access in this phase/u);
        expect.soft(text).toContain(copy[locale].descriptions[index]);
        expect.soft(text).toContain(copy[locale].hint);
        await expect(
          card.getByText(state === 'AUTHORIZED' ? (locale === 'zh' ? '已开启' : 'On') : locale === 'zh' ? '已关闭' : 'Off', { exact: true }),
        ).toBeVisible();
      }
      expect(f.calls).toHaveLength(callCount);
      const g = f.core.stack.dataLifecycle.ownerGenerations();
      const publicQuestion = 'dependency choices primary maintenance records';
      const request = await f.ok<{
        gap: { gapId: string; generation: number };
        plan: { planId: string; canonicalDigest: string };
        admission: { status: string; denialReasons: string[] };
      }>('/api/v1/p5/external-search/requests', {
        commandId: randomUUID(),
        cognitionId: f.standard.cognitionId,
        expectedRevisionId: f.standard.revisionId,
        requirementOrdinal: 0,
        requestText: 'Please search public maintenance evidence for this dependency.',
        publicQuestion,
        publicQuestionPubliclyApproved: true,
        expectedP5Revision: 1,
        expectedDataPermissionGeneration: g.permissionGeneration,
        expectedDeletionGeneration: g.deletionGeneration,
        expectedRestoreEpoch: 0,
      });
      expect(f.calls).toHaveLength(callCount);
      const started = await f.post<{ operationId?: string; error?: { code: string } }>('/api/v1/p5/external-search/operations', {
        gapId: request.gap.gapId,
        gapGeneration: request.gap.generation,
        planId: request.plan.planId,
        planDigest: request.plan.canonicalDigest,
      });
      if (state === 'AUTHORIZED') {
        expect(request.admission.status).toBe('ADMITTED');
        expect(started.status, JSON.stringify(started.body)).toBe(200);
        await expect
          .poll(async () => f.read(`/api/v1/p5/external-search/operations/${started.body.operationId}`), { timeout: 30_000 })
          .toMatchObject({
            status: 'COMPLETED',
            terminalReason: 'READABLE_WEB_SOURCE',
            sendIntentCount: 1,
            fetchCount: 1,
            readableSourceCount: 1,
          });
        expect(f.modelCalls).toEqual(['sapilume_external_evidence_relevance']);
      } else {
        expect(request.admission.status).toBe('DENIED');
        expect(request.admission.denialReasons).toContain(state === 'UNCONFIGURED' ? 'PROFILE_MISSING' : 'AUTHORIZATION_MISSING');
        expect(started.status).toBe(409);
        expect(started.body.error?.code).toMatch(/^EXTERNAL_SEARCH_START_DENIED:/u);
        expect(f.modelCalls).toHaveLength(0);
      }
      const searches = f.calls.filter((call) => call.url === 'https://api.tavily.com/search');
      const fetches = f.calls.filter((call) => call.url === 'https://evidence.example/report');
      expect(searches).toHaveLength(state === 'AUTHORIZED' ? 1 : 0);
      expect(fetches).toHaveLength(state === 'AUTHORIZED' ? 1 : 0);
      if (searches[0]) expect(JSON.parse(searches[0].body!.toString())).toMatchObject({ query: publicQuestion, include_raw_content: false });
      if (fetches[0]) {
        expect(fetches[0].headers.authorization).toBeUndefined();
        expect(fetches[0].headers.cookie).toBeUndefined();
      }
      const matrix = purposes.map((purpose, index) => ({ locale, state, purpose, sends: index === 0 ? searches.length : fetches.length, syntheticOnly: true }));
      await test.info().attach('ui03-matrix', { body: JSON.stringify(matrix), contentType: 'application/json' });
      console.log(`UI03_MATRIX ${JSON.stringify(matrix)}`);
      const settledCalls = f.calls.length;
      await page.goto(new URL('/settings', f.core.url).href);
      await page.getByRole('combobox', { name: locale === 'zh' ? '界面字号' : 'Text size', exact: true }).selectOption('200');
      await page.setViewportSize({ width: 320, height: 900 });
      await page.goto(new URL('/data-privacy', f.core.url).href);
      await expect(page.getByRole('heading', { name: copy[locale].labels[0], exact: true })).toBeVisible();
      await expectLayoutIntegrity(page, `UI03 ${locale} ${state} at 320px and 200% text`);
      expect(f.calls).toHaveLength(settledCalls);
    });
  }
