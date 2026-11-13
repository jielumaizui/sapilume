import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteCognitionRepository } from '../../apps/core/dist/adapters/sqlite/cognition-repository.js';
import { coreRuntimePlatformPolicyFor } from '../../apps/core/dist/composition/core-runtime-platform-policy.js';
import { startCore } from '../../apps/core/dist/composition/root.js';
import { executeOpenCommand, toStartCoreOptions } from '../../apps/core/dist/main.js';
import { exactDataUseScope } from '../../apps/core/dist/modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../../apps/core/dist/modules/user-control/agent-catalog.js';
import { ReadModelStore } from '../../apps/core/dist/support/read-models/read-model-store.js';
import { seedCognitionFixtures } from '../../apps/core/src/test-support/cognition-fixture.mjs';
import { ISOLATED_AGENT_PROBES } from '../../apps/core/src/test-support/isolated-agent-probes.mjs';
import { loopbackHttpsTransport } from '../../apps/core/src/test-support/loopback-https.ts';
import { BrokerSecureCredentialStore } from './credential-broker-client.mjs';
import { acquireE2EInstalledCore, E2ECoreService, resolveE2EInstallLayout } from './installed-core-lifecycle.mjs';

function isolatedCodexProbe(installationId) {
  return {
    probeCodex: () =>
      Promise.resolve({
        cli: { version: '0.142.0', error: null },
        desktop: { version: null, error: null },
        ideExtensionDetected: false,
        ideExtensionError: null,
        codexInstallationId: installationId,
        codexInstallationIdError: null,
      }),
  };
}

const mode = process.argv[2];
const installationRoot = process.argv[3];
const credentialSocketPath = process.argv[4];
const E2E_RUNTIME_PLATFORM_POLICY = coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform);

if (mode === undefined || installationRoot === undefined || credentialSocketPath === undefined) {
  throw new Error('command worker requires mode, installation root and credential socket');
}

class E2EPlatformAdapter {
  kind = 'e2e-process';
  credentialStoreLabel = 'isolated E2E credential broker';
  credentials = new BrokerSecureCredentialStore(credentialSocketPath);
  activeDataDir = installationRoot;

  defaultDataDir() {
    return this.activeDataDir;
  }

  resolveInstallLayout(_env, root = installationRoot) {
    return resolveE2EInstallLayout(root);
  }

  // The broker store is the installation credential owner for the isolated e2e
  // host; this completes the lifecycle platform contract (the production gate
  // requires it before any install/open mutation).
  installationCredentials(_layout) {
    return this.credentials;
  }

  createCoreLauncher(layout) {
    return new E2ECoreService(layout);
  }

  openBrowser(url) {
    return new Promise((resolveOpen, rejectOpen) => {
      if (process.send === undefined) {
        rejectOpen(new Error('command worker IPC is unavailable'));
        return;
      }
      process.send({ type: 'browser-open', url }, (error) => {
        if (error) {
          rejectOpen(error);
        } else {
          resolveOpen();
        }
      });
    });
  }
}

function send(message) {
  process.send?.(message);
}

const passthroughModelTransport = loopbackHttpsTransport();
const P5_MODEL_ENDPOINT = 'https://p5-model.e2e.invalid/v1/chat/completions';
const P5_STATEMENT = 'Always compare reversal cost before choosing a production dependency.';
const p5Applicability = {
  summary: 'Choosing a production dependency',
  activities: ['dependency selection'],
  objects: ['production dependency'],
  toolsTechnologies: [],
  environments: ['production'],
  audiences: [],
};
const p5ModelTransport = async (url, init) => {
  if (url !== P5_MODEL_ENDPOINT) return passthroughModelTransport(url, init);
  const body = JSON.parse(init.body);
  if (body.response_format?.json_schema?.name === 'sapilume_external_evidence_relevance') {
    const request = JSON.parse(body.messages[1].content);
    return new Response(
      JSON.stringify({
        model: body.model,
        choices: [
          {
            message: {
              content: JSON.stringify({
                candidates: request.spans.map((span) => ({
                  evidenceSpanId: span.evidenceSpanId,
                  relation: 'SUPPORTS',
                  coverage: 'COMPLETE',
                })),
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  const request = JSON.parse(body.messages[1].content);
  const extraction = request.modelPurpose === 'JUDGMENT_STANDARD_EXTRACTION';
  const targetSpanIds = extraction ? request.spans.map((span) => span.spanId) : [request.spans[0].spanId];
  const sourceRevisionIds = [...new Set((extraction ? request.spans : [request.spans[0]]).map((span) => span.sourceRevisionId))];
  const content = {
    interpretations: [
      {
        statement: extraction ? P5_STATEMENT : 'The synthetic test orchard has three trees.',
        type: extraction ? 'UserDecision' : 'WorldClaim',
        targetSpanIds,
        sourceRevisionIds,
        applicability: extraction
          ? p5Applicability
          : {
              summary: 'Synthetic profile verification',
              activities: ['model profile verification'],
              objects: ['synthetic orchard'],
              toolsTechnologies: [],
              environments: ['test'],
              audiences: [],
            },
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        assertionStatus: 'AUTO_DERIVED',
        confidence: 0.99,
        rationaleSummary: 'Synthetic, exact-reference E2E result.',
        relations: [],
        ...(extraction
          ? {
              judgmentStandard: {
                payload: {
                  trigger: {
                    decisionDomain: 'dependency selection',
                    situationSummary: 'A production dependency has meaningful reversal cost.',
                    requiredCues: ['production dependency'],
                    excludedCues: ['throwaway spike'],
                  },
                  judgmentMoves: [{ kind: 'COMPARE', prompt: 'Compare reversal cost before committing.', materiality: 'REQUIRED' }],
                  evidenceRequirements: [
                    {
                      role: 'MISSING_CONDITION',
                      description: 'Record the migration and rollback cost.',
                      acceptableSourceKindIds: ['USER_COMMAND'],
                      minIndependentGroups: 2,
                      requiresObjectiveObservation: false,
                    },
                  ],
                  applicability: p5Applicability,
                  recommendedObservation: 'Record the actual rollback effort after the decision.',
                },
                authorEvidenceSpanId: request.spans.find((span) => span.role === 'USER' && span.text.includes(P5_STATEMENT))?.spanId ?? null,
                applicabilityEvidenceSpanIds: [request.spans[0].spanId],
              },
            }
          : {}),
      },
    ],
  };
  return new Response(
    JSON.stringify({
      model: body.model,
      system_fingerprint: 'p5-e2e-model',
      choices: [{ message: { content: JSON.stringify(content) } }],
      usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
};

let robotsFetchProbe = null;

function awaitRobotsFetchAbort(input) {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(deadline);
      input.signal.removeEventListener('abort', aborted);
      send({ type: 'robots-fetch-aborted' });
      resolve({ outcome: 'FAILED', sendFact: 'UNKNOWN', error: new DOMException('synthetic body aborted', 'AbortError') });
    };
    const deadline = setTimeout(() => {
      input.signal.removeEventListener('abort', aborted);
      reject(new Error('ROBOTS_FETCH_ABORT_NOT_DELIVERED'));
    }, input.timeoutMs);
    if (input.signal.aborted) aborted();
    else input.signal.addEventListener('abort', aborted, { once: true });
  });
}

const p5PublicWebTransport = {
  async request(input) {
    if (input.method === 'GET' && input.url === 'https://api.tavily.com/usage')
      return {
        outcome: 'RESPONSE',
        response: {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ key: { usage: 0, limit: 1_000 }, account: { current_plan: 'Researcher', plan_usage: 0, plan_limit: 1_000 } })),
          url: input.url,
          peerAddress: '8.8.8.8',
        },
      };
    if (input.method === 'POST' && input.url === 'https://api.tavily.com/search')
      return {
        outcome: 'RESPONSE',
        response: {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              results: [
                { title: 'Public maintenance report', url: robotsFetchProbe?.url ?? 'https://evidence.example/report', content: 'Provider metadata only' },
              ],
            }),
          ),
          url: input.url,
          peerAddress: '8.8.8.8',
        },
      };
    if (input.method === 'GET' && input.url === 'https://evidence.example/robots.txt' && robotsFetchProbe !== null) {
      const body = Buffer.from(`User-agent: *\nDisallow: /${'*a'.repeat(20)}b$\n`);
      send({ type: 'robots-response', contentBytes: body.length });
      return { outcome: 'RESPONSE', response: { statusCode: 200, headers: { 'content-type': 'text/plain' }, body, url: input.url, peerAddress: '8.8.8.8' } };
    }
    if (input.method === 'GET' && input.url === 'https://evidence.example/robots.txt')
      return { outcome: 'RESPONSE', response: { statusCode: 404, headers: {}, body: Buffer.alloc(0), url: input.url, peerAddress: '8.8.8.8' } };
    if (input.method === 'GET' && (input.url === 'https://evidence.example/report' || input.url === robotsFetchProbe?.url)) {
      if (robotsFetchProbe !== null) {
        send({ type: 'robots-fetch-body' });
        if (robotsFetchProbe.holdBody) return awaitRobotsFetchAbort(input);
      }
      return {
        outcome: 'RESPONSE',
        response: {
          statusCode: 200,
          headers: { 'content-type': 'text/plain', link: '<https://creativecommons.org/publicdomain/zero/1.0/>; rel="license"' },
          body: Buffer.from('Readable public maintenance evidence.\n\nSecond exact paragraph.'),
          url: input.url,
          peerAddress: '8.8.8.8',
        },
      };
    }
    throw new Error(`P5_E2E_UNEXPECTED_PUBLIC_WEB_REQUEST:${input.method}:${input.url}`);
  },
};

// P2-01D: the optional synthetic conversation history reader. The fixture JSON
// lives inside the isolated installation root; the reader is injected through the
// composition (conversationHistoryReaders), and seeding calls owner APIs on
// the composition's own stack — never a direct database write.
class SyntheticHistoryReader {
  readerId = 'e2e-history-reader';
  readerVersion = 1;

  constructor(fixture) {
    this.fixture = fixture;
    this.pages = [...fixture.pages];
  }

  async describeRanges({ cursor }) {
    const page = this.pages.shift();
    return page ?? { ranges: [], nextCursor: cursor, complete: true };
  }

  async readRangeEvents({ nativeRangeKey }) {
    return {
      events: this.fixture.events[nativeRangeKey] ?? [],
      nextCursor: null,
      complete: true,
    };
  }
}

async function seedConversationHistory(core, fixture, reader) {
  const stack = core.stack;
  const registration = stack.userControl.registerAgent('codex', 'enabled');
  const userId = stack.userControl.getState().userId;
  // Live turns enter through the same capture acceptance and inbox drain.
  for (const event of fixture.liveEvents ?? []) {
    const payloadSha256 = `sha256:${createHash('sha256').update(event.payload, 'utf8').digest('hex')}`;
    const accepted = stack.sourceEvidence.connectorCapture.accept(
      {
        userId,
        agentRegistrationId: registration.agentRegistrationId,
        connectorInstallationId: fixture.stream.connectorInstallationId,
        nativeSessionId: fixture.stream.nativeSessionId,
        nativeTurnId: event.nativeTurnId,
        eventKind: event.eventKind,
        origin: 'LIVE',
        bridgeRequestId: `e2e-live-${event.nativeTurnId}-${event.eventKind}`,
        agentSessionGeneration: 1,
        permissionGeneration: 0,
        deletionGenerationObserved: 0,
        stopCycle: event.eventKind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
        stopHookActive: event.eventKind === 'ASSISTANT_STOP_OBSERVED' ? false : null,
        payloadSha256,
        payload: event.payload,
        cwdHint: null,
        occurredAtMs: event.occurredAtMs ?? 1,
        capturedAtMs: Date.now(),
      },
      { maxPendingEvents: 100, maxPendingPayloadBytes: 1_000_000 },
    );
    if (accepted.inboxId !== null) stack.agentGateway.drainInboxEvent(accepted.inboxId);
  }
  const history = stack.sourceEvidence.conversationHistory;
  stack.dataLifecycle.grantUse({
    useKind: 'CONVERSATION_HISTORY_READ',
    userId,
    scope: exactDataUseScope({ agent: registration.agentRegistrationId }),
  });
  const stream = history.registerHistoryStream({
    userId,
    agentRegistrationId: registration.agentRegistrationId,
    connectorInstallationId: fixture.stream.connectorInstallationId,
    surfaceId: fixture.stream.surfaceId,
    nativeSessionId: fixture.stream.nativeSessionId,
    readerId: reader.readerId,
    readerVersion: reader.readerVersion,
  });
  for (;;) {
    const synced = await history.discoverHistoryRanges({
      historyStreamId: stream.historyStreamId,
      restart: false,
    });
    if (synced.complete) break;
  }
  return { historyStreamId: stream.historyStreamId };
}

async function seedExportFixture(core, input) {
  const stack = core.stack;
  const userId = stack.userControl.getState().userId;
  let basisSpanRefs = [];
  let sourceId = null;
  if (input.withEvidence === true) {
    // The FILE owner two-phase seam; the first cognition cites its span.
    const prepared = await stack.sourceEvidence.prepareFileIngestion({
      importRequestId: 'e2e-export-import',
      fileOriginId: 'e2e-export-origin',
      userId,
      mode: 'IMPORT_ONLY',
      displayName: 'export-evidence.md',
      fileName: 'export-evidence.md',
      declaredMimeType: 'text/markdown',
      permissionGeneration: 0,
      originalBytes: Buffer.from('e2e export evidence body', 'utf8'),
      target: null,
      receivedAtMs: 5,
    });
    const committed = stack.sourceEvidence.commitPreparedFile(prepared);
    sourceId = committed.sourceId;
    basisSpanRefs = [
      {
        evidenceSpanId: committed.evidenceSpanId,
        sourceRevisionId: committed.sourceRevisionId,
        sourceId: committed.sourceId,
        ordinal: 0,
      },
    ];
  }
  const count = input.cognitions ?? 1;
  const filler = 'x'.repeat(Math.max(0, (input.statementSize ?? 32) - 24));
  seedCognitionFixtures({
    database: stack.db,
    repository: new SqliteCognitionRepository(stack.db, new ReadModelStore(stack.db)),
    cognitions: Array.from({ length: count }, (_, index) => ({
      cognitionId: `e2e-cognition-${index}`,
      revisionId: `e2e-revision-${index}`,
      statement: `e2e export cognition ${index} ${filler}`,
      basisSpanRefs: index === 0 ? basisSpanRefs : [],
      createdAtMs: 10 + index,
    })),
  });
  return { cognitionCount: count, sourceId };
}

async function seedPortableArchiveFixture(core) {
  const stack = core.stack;
  // Keep ENCRYPTING observable while the browser verifies the live region.
  // This is a real SourceEvidence-owned content object in the temporary Core,
  // not a production delay or a mocked archive writer.
  stack.sourceEvidence.configureFileMaxSizeMiB(64, 0);
  const originalBytes = Buffer.alloc(64 * 1024 * 1024, 0x61);
  const prepared = await stack.sourceEvidence.prepareFileIngestion({
    importRequestId: 'e2e-portable-archive-content',
    fileOriginId: 'e2e-portable-archive-origin',
    userId: stack.userControl.getState().userId,
    mode: 'IMPORT_ONLY',
    displayName: 'portable-archive-content.md',
    fileName: 'portable-archive-content.md',
    declaredMimeType: 'text/markdown',
    permissionGeneration: 0,
    originalBytes,
    target: null,
    receivedAtMs: 5,
  });
  const committed = stack.sourceEvidence.commitPreparedFile(prepared);
  return { sourceId: committed.sourceId, contentBytes: originalBytes.byteLength };
}

async function seedJudgmentProposalFixture(core) {
  const stack = core.stack;
  const userId = stack.userControl.getState().userId;
  const connection = stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('isolated Codex registration missing');
  const saved = await stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: P5_MODEL_ENDPOINT,
    modelId: 'p5-e2e-model',
    credential: { action: 'set', secret: 'p5-e2e-model-secret' },
    limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 2_048, timeoutMs: 5_000 },
  });
  const verified = await stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: saved.profileId, expectedGeneration: saved.generation });
  await stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: verified.profileId, expectedGeneration: verified.generation });
  stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: verified.profileId,
      profileGeneration: verified.generation,
      modelRole: 'LLM',
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
      destinationFingerprint: verified.destinationFingerprint,
    }),
  });
  const sourceIds = [];
  for (const [index, text] of [
    P5_STATEMENT,
    `${P5_STATEMENT} This rule held in a second independent episode.`,
    `${P5_STATEMENT} This rule held in a third independent episode.`,
  ].entries()) {
    const run = stack.agentRuntime.ensureNativeRun({
      turnId: `p5-e2e-turn-${index + 1}`,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p5-e2e-installation',
      agentSessionGeneration: 1,
      nativeSessionId: `p5-e2e-session-${index + 1}`,
      nativeTurnId: `p5-e2e-native-turn-${index + 1}`,
    }).record;
    const feedback = stack.runFeedback.record({
      userId,
      runId: run.runId,
      exposureId: null,
      commandId: `p5-e2e-evidence-${index + 1}`,
      text,
    });
    sourceIds.push(feedback.sourceId);
  }
  return { sourceIds };
}

async function seedExternalEvidenceModelFixture(core) {
  const stack = core.stack;
  const saved = await stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: P5_MODEL_ENDPOINT,
    modelId: 'p5-e2e-model',
    credential: { action: 'set', secret: 'p5-e2e-model-secret' },
    limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 2_048, timeoutMs: 5_000 },
  });
  const verified = await stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: saved.profileId, expectedGeneration: saved.generation });
  await stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: verified.profileId, expectedGeneration: verified.generation });
  stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId: stack.userControl.getState().userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: verified.profileId,
      profileGeneration: verified.generation,
      modelRole: 'LLM',
      modelPurpose: 'EXTERNAL_EVIDENCE_RELEVANCE',
      destinationFingerprint: verified.destinationFingerprint,
    }),
  });
  return { profileId: verified.profileId };
}

async function runCore(platform) {
  const rawPort = process.argv[5];
  const installed = await acquireE2EInstalledCore({
    installationRoot,
    requestedPort: rawPort === undefined ? undefined : Number(rawPort),
    credentials: platform.credentials,
  });
  platform.activeDataDir = installed.dataDir;
  const flags = {
    dataDir: installationRoot,
    ...(rawPort === undefined ? {} : { port: Number(rawPort) }),
    noOpen: false,
  };
  const isolatedInstallationId = process.env.SAPILUME_E2E_CODEX_INSTALLATION_ID;
  const agentProbes =
    isolatedInstallationId === undefined ? ISOLATED_AGENT_PROBES : { ...ISOLATED_AGENT_PROBES, codexProbe: isolatedCodexProbe(isolatedInstallationId) };
  const historyFixturePath = process.env.SAPILUME_E2E_HISTORY_FIXTURE;
  const historyFixture = historyFixturePath === undefined ? null : JSON.parse(readFileSync(historyFixturePath, 'utf8'));
  const historyReader = historyFixture === null ? null : new SyntheticHistoryReader(historyFixture);
  let core;
  try {
    core = await startCore({
      ...toStartCoreOptions(flags),
      platform,
      lifecycle: installed.lifecycle,
      runtimePlatformPolicy: E2E_RUNTIME_PLATFORM_POLICY,
      ...agentProbes,
      modelTransport: p5ModelTransport,
      publicWebTransport: p5PublicWebTransport,
      ...(historyReader === null ? {} : { conversationHistoryReaders: [historyReader] }),
    });
  } catch (error) {
    installed.release();
    throw error;
  }
  send({
    type: 'core-ready',
    canonicalUrl: core.url,
    dataDir: core.dataDir,
    runtimeRoot: join(installed.layout.controlRoot, 'runtime'),
  });
  let closing = false;
  const close = async (exitCode, notifyParent) => {
    if (closing) return;
    closing = true;
    let failure = null;
    try {
      await core.close();
    } catch (error) {
      failure = error;
    } finally {
      installed.release();
    }
    if (failure === null) {
      if (notifyParent) send({ type: 'core-stopped' });
      setImmediate(() => process.exit(exitCode));
    } else {
      if (notifyParent) {
        send({
          type: 'fatal',
          error: {
            code: failure?.code,
            message: failure instanceof Error ? failure.message : String(failure),
          },
        });
      }
      setImmediate(() => process.exit(1));
    }
  };
  const requestClose = (exitCode, notifyParent) => {
    if (closing) {
      if (!notifyParent) setImmediate(() => process.exit(exitCode));
      return;
    }
    void close(exitCode, notifyParent);
  };
  process.on('message', async (message) => {
    if (message?.type === 'stop') {
      requestClose(0, true);
    } else if (message?.type === 'seed-robots-fetch') {
      robotsFetchProbe = { url: `https://evidence.example/${'a'.repeat(300)}`, holdBody: message.holdBody === true };
      send({ type: 'robots-fetch-seeded' });
    } else if (message?.type === 'seed-history' && historyReader !== null) {
      try {
        send({
          type: 'history-seeded',
          ...(await seedConversationHistory(core, historyFixture, historyReader)),
        });
      } catch (error) {
        send({
          type: 'fatal',
          error: {
            code: error?.code,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    } else if (message?.type === 'seed-export') {
      // P2-01E: seeding calls owner seams on the composition's own stack.
      seedExportFixture(core, message)
        .then((seeded) => send({ type: 'export-seeded', ...seeded }))
        .catch((error) =>
          send({
            type: 'fatal',
            error: {
              code: error?.code,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
    } else if (message?.type === 'seed-portable-archive') {
      seedPortableArchiveFixture(core)
        .then((seeded) => send({ type: 'portable-archive-seeded', ...seeded }))
        .catch((error) =>
          send({
            type: 'fatal',
            error: {
              code: error?.code,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
    } else if (message?.type === 'seed-judgment-proposal') {
      seedJudgmentProposalFixture(core)
        .then((seeded) => send({ type: 'judgment-proposal-seeded', ...seeded }))
        .catch((error) =>
          send({
            type: 'fatal',
            error: {
              code: error?.code,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
    } else if (message?.type === 'seed-external-evidence-model') {
      seedExternalEvidenceModelFixture(core)
        .then((seeded) => send({ type: 'external-evidence-model-seeded', ...seeded }))
        .catch((error) =>
          send({
            type: 'fatal',
            error: { code: error?.code, message: error instanceof Error ? error.message : String(error) },
          }),
        );
    }
  });
  process.on('disconnect', () => requestClose(1, false));
  process.on('SIGINT', () => requestClose(1, false));
  process.on('SIGTERM', () => requestClose(1, false));
}

async function runLauncher(platform) {
  const opened = await executeOpenCommand({ dataDir: installationRoot, noOpen: false }, platform);
  await new Promise((resolveSent, rejectSend) => {
    if (process.send === undefined) {
      rejectSend(new Error('command worker IPC is unavailable'));
      return;
    }
    process.send({ type: 'launcher-done', canonicalUrl: opened.canonicalUrl }, (error) => {
      if (error) rejectSend(error);
      else resolveSent();
    });
  });
  setImmediate(() => process.exit(0));
}

const platform = new E2EPlatformAdapter();
const operation = mode === 'core' ? runCore(platform) : mode === 'open' ? runLauncher(platform) : null;

if (operation === null) {
  throw new Error(`unknown command worker mode: ${mode}`);
}

operation.catch((error) => {
  send({
    type: 'fatal',
    error: {
      code: error?.code,
      message: error instanceof Error ? error.message : String(error),
    },
  });
  setImmediate(() => process.exit(1));
});
