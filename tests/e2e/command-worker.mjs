import {
  executeOpenCommand,
  toStartCoreOptions,
} from '../../apps/core/dist/main.js';
import { startCore } from '../../apps/core/dist/composition/root.js';
import { BrokerSecureCredentialStore } from './credential-broker-client.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Installation detection is the production read-only probe. The plugin probe
// stays deterministic because E2E must never install into the user's profile.
const E2E_PLUGIN_PROBE = {
  probeCodexPlugin: () =>
    Promise.resolve({
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: null,
    }),
};

// Performance fixtures exercise the Control Center data surfaces, not Agent
// installation detection. Keeping this probe explicit prevents that isolated
// path from reading the user's CODEX_HOME; real Agent E2E continues to use the
// production read-only probe by default.
const E2E_NO_CODEX_PROBE = {
  probeCodex: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    }),
};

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
const dataDir = process.argv[3];
const credentialSocketPath = process.argv[4];

if (mode === undefined || dataDir === undefined || credentialSocketPath === undefined) {
  throw new Error('command worker requires mode, data-dir and credential socket');
}

class E2EPlatformAdapter {
  kind = 'e2e-process';
  credentials = new BrokerSecureCredentialStore(credentialSocketPath);

  defaultDataDir() {
    return dataDir;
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

// P2-01D: the optional synthetic conversation history reader. The fixture JSON
// lives inside the temporary data dir; the reader is injected through the
// composition (conversationHistoryReaders), and seeding calls owner APIs on
// the composition's own stack — never a direct database write.
class SyntheticHistoryReader {
  readerId = 'e2e-history-reader';
  readerVersion = 1;

  constructor(fixture) {
    this.fixture = fixture;
    this.pages = [...fixture.pages];
  }

  describeRanges({ cursor }) {
    const page = this.pages.shift();
    return page ?? { ranges: [], nextCursor: cursor, complete: true };
  }

  readRangeEvents({ nativeRangeKey }) {
    return this.fixture.events[nativeRangeKey] ?? [];
  }
}

function seedConversationHistory(core, fixture, reader) {
  const stack = core.stack;
  const registration = stack.userControl.registerAgent('codex', 'enabled');
  const userId = stack.userControl.getState().userId;
  // Live turns enter through the same capture acceptance and inbox drain.
  for (const event of fixture.liveEvents ?? []) {
    const payloadSha256 =
      `sha256:${createHash('sha256').update(event.payload, 'utf8').digest('hex')}`;
    const accepted = stack.sourceEvidence.connectorCapture.accept({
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
    }, { maxPendingEvents: 100, maxPendingPayloadBytes: 1_000_000 });
    if (accepted.inboxId !== null) stack.agentGateway.drainInboxEvent(accepted.inboxId);
  }
  const history = stack.sourceEvidence.conversationHistory;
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
    const synced = history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    if (synced.complete) break;
  }
  return { historyStreamId: stream.historyStreamId };
}

async function runCore(platform) {
  const rawPort = process.argv[5];
  const flags = {
    dataDir,
    ...(rawPort === undefined ? {} : { port: Number(rawPort) }),
    noOpen: false,
  };
  const isolatedInstallationId = process.env.SAPILUME_E2E_CODEX_INSTALLATION_ID;
  const codexProbe = isolatedInstallationId !== undefined
    ? isolatedCodexProbe(isolatedInstallationId)
    : process.env.SAPILUME_E2E_NO_CODEX_PROBE === '1'
      ? E2E_NO_CODEX_PROBE
      : undefined;
  const historyFixturePath = process.env.SAPILUME_E2E_HISTORY_FIXTURE;
  const historyFixture = historyFixturePath === undefined
    ? null
    : JSON.parse(readFileSync(historyFixturePath, 'utf8'));
  const historyReader = historyFixture === null
    ? null
    : new SyntheticHistoryReader(historyFixture);
  const core = await startCore({
    ...toStartCoreOptions(flags),
    platform,
    ...(codexProbe === undefined ? {} : { codexProbe }),
    codexPluginProbe: E2E_PLUGIN_PROBE,
    ...(historyReader === null ? {} : { conversationHistoryReaders: [historyReader] }),
  });
  send({ type: 'core-ready', canonicalUrl: core.url });
  process.on('message', (message) => {
    if (message?.type === 'stop') {
      void core.close().then(() => {
        send({ type: 'core-stopped' });
        setImmediate(() => process.exit(0));
      });
    } else if (message?.type === 'seed-history' && historyReader !== null) {
      try {
        send({ type: 'history-seeded', ...seedConversationHistory(core, historyFixture, historyReader) });
      } catch (error) {
        send({
          type: 'fatal',
          error: {
            code: error?.code,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
  });
}

async function runLauncher(platform) {
  const opened = await executeOpenCommand({ dataDir, noOpen: false }, platform);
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
