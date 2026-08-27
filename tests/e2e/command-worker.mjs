import { executeOpenCommand, toStartCoreOptions } from '../../apps/core/dist/main.js';
import { coreRuntimePlatformPolicyFor } from '../../apps/core/dist/composition/core-runtime-platform-policy.js';
import { startCore } from '../../apps/core/dist/composition/root.js';
import { exactDataUseScope } from '../../apps/core/dist/modules/data-lifecycle/data-lifecycle-contract.js';

import { SqliteCognitionRepository } from '../../apps/core/dist/adapters/sqlite/cognition-repository.js';
import { ReadModelStore } from '../../apps/core/dist/support/read-models/read-model-store.js';
import { BrokerSecureCredentialStore } from './credential-broker-client.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { acquireE2EInstalledCore, E2ECoreService, resolveE2EInstallLayout } from './installed-core-lifecycle.mjs';
import { ISOLATED_AGENT_PROBES } from '../../apps/core/src/test-support/isolated-agent-probes.mjs';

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

// P2-02A e2e seam: the model path is HTTPS-only in production; the harness
// speaks to the loopback contract server over real TLS, trusting only the
// checked-in test fixture certificate (apps/core/test-fixtures/loopback-https).
// Mirrors apps/core/src/test-support/loopback-https.ts — that helper is
// excluded from dist, so the worker keeps its own copy; update both together.
const E2E_MODEL_CA = readFileSync(new URL('../../apps/core/test-fixtures/loopback-https/cert.pem', import.meta.url), 'utf8');

function e2eModelTransport(url, init) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpsRequest(
      url,
      {
        method: init.method,
        headers: init.headers,
        ca: E2E_MODEL_CA,
        servername: 'localhost',
      },
      (response) => {
        // Mirror loopback-https.ts: transparent content-encoding decode and a
        // cancel-safe stream (a capped reader may close first).
        const encoding = response.headers['content-encoding'];
        const decoded =
          encoding === 'gzip'
            ? response.pipe(createGunzip())
            : encoding === 'deflate'
              ? response.pipe(createInflate())
              : encoding === 'br'
                ? response.pipe(createBrotliDecompress())
                : response;
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (typeof value !== 'string') continue;
          if (encoding !== undefined && (name === 'content-length' || name === 'content-encoding')) {
            continue;
          }
          headers.set(name, value);
        }
        let closed = false;
        const body = new ReadableStream({
          start(controller) {
            decoded.on('data', (chunk) => {
              if (!closed) controller.enqueue(new Uint8Array(chunk));
            });
            decoded.on('end', () => {
              if (!closed) {
                closed = true;
                controller.close();
              }
            });
            decoded.on('error', (error) => {
              if (!closed) {
                closed = true;
                controller.error(error);
              }
            });
          },
          cancel() {
            closed = true;
            response.destroy();
          },
        });
        resolvePromise(new Response(body, { status: response.statusCode ?? 0, headers }));
      },
    );
    const onAbort = () => req.destroy(new Error('sapilume-e2e-transport-abort'));
    if (init.signal.aborted) onAbort();
    else init.signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', rejectPromise);
    req.write(init.body);
    req.end();
  });
}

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
  // The canonical commit seam mirrored from the shared test fixture at
  // apps/core/src/test-support/cognition-fixture.ts (test-support is excluded
  // from dist, so this mjs worker keeps its own copy; any change to the
  // commit seam must update both).
  for (let index = 0; index < count; index += 1) {
    const cognitionId = `e2e-cognition-${index}`;
    stack.db.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, source_id, source_revision_id, request_id_fingerprint,
         target_span_refs_json, context_span_refs_json, observed_deletion_generation,
         processor_version, priority, subject_key, window_plan_json, created_at_ms
       ) VALUES (?, 'EXPLICIT_COMMAND', NULL, NULL, NULL, '[]', '[]', 0, 'e2e-export', 1, NULL, NULL, 1)`,
      `trigger-${cognitionId}`,
    );
    stack.db.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, priority,
         created_at_ms, updated_at_ms, terminal_at_ms
       ) VALUES (?, ?, 'completed', ?, 1, 1, 1, 1)`,
      `operation-${cognitionId}`,
      `trigger-${cognitionId}`,
      `sha256:e2e-export-${index}`,
    );
    new SqliteCognitionRepository(stack.db, new ReadModelStore(stack.db)).insertCognitionWithFirstRevision({
      cognitionId,
      revisionId: `e2e-revision-${index}`,
      statement: `e2e export cognition ${index} ${filler}`,
      type: 'WorldClaim',
      applicability: {
        summary: 'e2e export fixture',
        activities: [],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: `operation-${cognitionId}`,
      basisSpanRefs: (index === 0 ? basisSpanRefs : []).map((ref, ordinal) => ({ ...ref, ordinal })),
      createdAtMs: 10 + index,
    });
  }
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
      modelTransport: e2eModelTransport,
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
  process.on('message', async (message) => {
    if (message?.type === 'stop') {
      void close(0, true);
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
    }
  });
  process.on('disconnect', () => void close(1, false));
  process.on('SIGINT', () => void close(1, false));
  process.on('SIGTERM', () => void close(1, false));
}

async function runLauncher(platform) {
  const opened = await executeOpenCommand({ dataDir: installationRoot, noOpen: false }, platform);
  send({ type: 'launcher-done', canonicalUrl: opened.canonicalUrl });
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
