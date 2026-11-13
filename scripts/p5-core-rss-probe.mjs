import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const [mode, snapshotPath] = process.argv.slice(2);
if (!['startup', 'enabled', 'disabled'].includes(mode) || (mode !== 'startup' && !snapshotPath)) {
  throw new Error('usage: p5-core-rss-probe.mjs startup | enabled|disabled SNAPSHOT_DB');
}

const root = process.cwd();
const moduleAt = (path) => import(pathToFileURL(join(root, 'apps/core', path)).href);
const { startCore } = await moduleAt('dist/composition/root.js');
const { coreRuntimePlatformPolicyFor } = await moduleAt('dist/composition/core-runtime-platform-policy.js');
const { FakePlatformAdapter } = await moduleAt('dist/platform/platform-adapter.js');
const { CODEX_AGENT_TYPE } = await moduleAt('dist/modules/user-control/agent-catalog.js');
const { exactDataUseScope } = await moduleAt('dist/modules/data-lifecycle/data-lifecycle-contract.js');
const { ISOLATED_AGENT_PROBES } = await moduleAt('src/test-support/isolated-agent-probes.mjs');
const WARMUPS = 3;
const CONTEXT_SAMPLES = 300;
const RSS_SAMPLES = 30;

function percentile(samples, fraction) {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Core probe port missing');
  await new Promise((resolveClose) => server.close(resolveClose));
  return address.port;
}

const probeRoot = mkdtempSync(join(tmpdir(), 'sapilume-p5-core-rss-'));
const dataDir = join(probeRoot, 'data');
const uiDir = join(probeRoot, 'ui');
mkdirSync(dataDir);
mkdirSync(uiDir);
writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
if (snapshotPath) copyFileSync(resolve(snapshotPath), join(dataDir, 'sapilume.db'));
let core;
try {
  core = await startCore({
    dataDir,
    uiDir,
    platform: new FakePlatformAdapter(dataDir),
    runtimePlatformPolicy: coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform),
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  if (
    (process.platform === 'darwin' || process.platform === 'win32') &&
    (core.stack.db.pragmaValue('journal_mode') !== 'wal' ||
      core.stack.db.pragmaValue('synchronous') !== 2 ||
      core.stack.db.pragmaValue('wal_autocheckpoint') !== 0)
  ) {
    throw new Error('P5 Core probe did not activate the host checkpoint policy');
  }
  let included = 0;
  const contextSamplesMs = [];
  const contextOutcomes = { PREPARED: 0, EMPTY: 0 };
  const ordinaryOutcomes = { PREPARED: 0, EMPTY: 0 };
  if (mode !== 'startup') {
    if (mode === 'disabled') {
      const current = core.stack.p5Settings.read();
      core.stack.p5Settings.configure({
        p5Enabled: false,
        judgmentStandardFormationEnabled: current.judgmentStandardFormationEnabled,
        expectedP5Revision: current.p5Revision,
        expectedJudgmentStandardFormationRevision: current.judgmentStandardFormationRevision,
      });
    }
    if (core.stack.p5Settings.read().p5Enabled !== (mode === 'enabled')) throw new Error('Core probe P5 mode mismatch');
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Core probe isolated Codex registration missing');
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    for (let index = 0; index < WARMUPS + CONTEXT_SAMPLES + 1; index += 1) {
      const decisionProbe = index === WARMUPS + CONTEXT_SAMPLES;
      const turnId = randomUUID();
      const nativeSessionId = `p5-rss-probe-${index}`;
      const captureScope = core.stack.sourceEvidence.connectorCapture.conversationScope({
        userId: core.stack.userControl.getState().userId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'p5-rss-probe',
        nativeSessionId,
        nativeTurnId: turnId,
      });
      if (!captureScope.available) throw new Error('Core probe capture scope unavailable');
      const started = performance.now();
      const result = await core.stack.agentRuntime.requestContextForRun(
        {
          turnId,
          nativeTurnId: turnId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: 'p5-rss-probe',
          agentSessionGeneration: 1,
          nativeSessionId,
          userId: core.stack.userControl.getState().userId,
          contextPermissionGeneration: grant.generation,
          deletionGenerationObserved: core.stack.dataLifecycle.ownerGenerations().deletionGeneration,
          conversationCaptureGeneration: captureScope.conversationCaptureGeneration,
          taskText: decisionProbe
            ? 'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.'
            : 'Summarize the current workspace status.',
          currentCwd: null,
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      );
      if ('transient' in result) throw new Error(`Core probe Context transient: ${JSON.stringify(result)}`);
      if (result.delivery.outcome !== 'PREPARED' && result.delivery.outcome !== 'EMPTY') {
        throw new Error(`Core probe Context did not settle with a Pack: ${result.delivery.outcome}`);
      }
      contextOutcomes[result.delivery.outcome] += 1;
      if (!decisionProbe) ordinaryOutcomes[result.delivery.outcome] += 1;
      if (index >= WARMUPS && !decisionProbe) contextSamplesMs.push(performance.now() - started);
      const pack = core.stack.db.get('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', result.record.runId);
      if (!pack) throw new Error(`Core probe ${result.delivery.outcome} Context Pack missing`);
      if (core.stack.context.explain({ packId: pack.pack_id })?.decisionSupport?.frame.reason === 'INCLUDED') included += 1;
    }
  }
  const rss = [];
  for (let index = 0; index < RSS_SAMPLES; index += 1) {
    await new Promise((resolveSample) => setTimeout(resolveSample, 100));
    rss.push(process.memoryUsage().rss);
  }
  const pageCount = core.stack.db.get('PRAGMA page_count')?.page_count;
  const pageSize = core.stack.db.get('PRAGMA page_size')?.page_size;
  if (!Number.isSafeInteger(pageCount) || !Number.isSafeInteger(pageSize)) throw new Error('Core probe database size missing');
  process.stdout.write(
    `P5 Core stable RSS: ${JSON.stringify({
      mode,
      included,
      contextOutcomes,
      ordinaryOutcomes,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      warmups: WARMUPS,
      samples: rss.length,
      contextSampleCount: contextSamplesMs.length,
      contextSamplesMs,
      contextP95Ms: contextSamplesMs.length === 0 ? null : percentile(contextSamplesMs, 0.95),
      contextP99Ms: contextSamplesMs.length === 0 ? null : percentile(contextSamplesMs, 0.99),
      rssSamplesBytes: rss,
      p95Bytes: percentile(rss, 0.95),
      maxBytes: Math.max(...rss),
      dbBytes: pageCount * pageSize,
    })}\n`,
  );
} finally {
  try {
    await core?.close();
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}
