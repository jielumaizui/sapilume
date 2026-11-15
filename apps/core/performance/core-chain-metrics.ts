import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, vi } from 'vitest';
import type { PreparedContextPack } from '../src/modules/context/context-contract.js';
import type { ContextWorkerPool } from '../src/modules/context/context-worker-pool.js';
import { observeContentReads } from './core-chain-content-reads.js';
import { type PerformanceCore, settlePerformanceMaintenance } from './core-chain-performance-fixture.js';
import { childProcessesByCommandFragment, residentBytes } from './process-memory.js';

class ChildRssLimitError extends Error {
  constructor(bytes: number) {
    super(`Context child RSS ${bytes} exceeds 268435456 bytes`);
    this.name = 'ChildRssLimitError';
  }
}

const CompiledPool = (await import('../dist/modules/context/context-worker-pool.js')).ContextWorkerPool as unknown as typeof ContextWorkerPool;

function readSegmentInput() {
  const cell = process.env['SAPILUME_PERF_CELL'];
  const output = process.env['SAPILUME_PERF_OUTPUT'];
  const segment = process.env['SAPILUME_PERF_SEGMENT'];
  const samples = Number(process.env['SAPILUME_PERF_SAMPLES']);
  const warmups = Number(process.env['SAPILUME_PERF_WARMUPS']);
  const block = Number(process.env['SAPILUME_PERF_BLOCK']);
  if (!cell || !output || !segment || !Number.isInteger(samples) || samples < 1 || !Number.isInteger(warmups) || warmups < 0 || !Number.isInteger(block)) {
    throw new Error('Explicit core-chain segment parameters are required');
  }
  const identity = process.env['SAPILUME_PERF_IDENTITY'] ? JSON.parse(process.env['SAPILUME_PERF_IDENTITY']!) : null;
  if (identity !== null) {
    const root = realpathSync(resolve(process.cwd(), '../..'));
    expect(root).toBe(identity.root);
    expect(realpathSync(process.execPath)).toBe(identity.node);
    expect(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(identity.commit);
    expect(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim()).toBe('');
    const receipt = JSON.parse(readFileSync(resolve(root, 'node_modules/.cache/sapilume/build-receipt.json'), 'utf8'));
    expect(createHash('sha256').update(JSON.stringify(receipt)).digest('hex')).toBe(identity.buildReceiptHash);
  }
  return { cell, output, segment, samples, warmups, block, identity };
}

const frozenInput = readSegmentInput();
export function segmentInput() {
  return frozenInput;
}

export function corpusCut(fixture: PerformanceCore) {
  const db = fixture.core.stack.db;
  return {
    source: db.get('SELECT COUNT(*) AS count FROM se_source_revisions'),
    heads: db.get('SELECT watermark,context_watermark,active_head_count FROM cg_owner_state'),
    lexical: fixture.core.stack.cognitionLexicalIndex.projectionStatus(),
    vectors: db.all('SELECT generation_id,status FROM app_cognition_vector_generations ORDER BY generation_id'),
    grants: db.all('SELECT use_kind,current_generation FROM dl_data_use_generations ORDER BY use_kind'),
  };
}

/** Observe the real compiled pool; expected eligibility comes from the frozen corpus, not the new selector. */
export function observeContext(fixture: PerformanceCore, size?: number) {
  // This expected corpus is independent of the observed selector. Build its
  // immutable encoding before requests; the time-bound digest is still checked
  // independently for every result below.
  const expectedTuples =
    size === undefined
      ? undefined
      : JSON.stringify(
          Array.from({ length: size - 4 }, (_, index) => {
            const suffix = String(index + 4).padStart(6, '0');
            return [`perf-revision-${suffix}`, `perf-cognition-${suffix}`];
          }),
        );
  let prepared: PreparedContextPack | undefined;
  let selectionMs = 0;
  let selectionCalls = 0;
  const selectionDurationsMs: number[] = [];
  let prepareStarted = 0;
  let committedAt = 0;
  const select = CompiledPool.prototype.select;
  const poolSpy = vi.spyOn(CompiledPool.prototype, 'select').mockImplementation(async function (this: ContextWorkerPool, input) {
    const start = performance.now();
    selectionCalls++;
    try {
      return await select.call(this, input);
    } finally {
      const elapsed = performance.now() - start;
      selectionDurationsMs.push(elapsed);
      selectionMs += elapsed;
    }
  });
  const prepare = fixture.core.stack.context.prepare.bind(fixture.core.stack.context);
  const prepareSpy = vi.spyOn(fixture.core.stack.context, 'prepare').mockImplementation(async (input) => {
    if (prepareStarted === 0) prepareStarted = performance.now();
    prepared = await prepare(input);
    return prepared;
  });
  const commit = fixture.core.stack.context.commit.bind(fixture.core.stack.context);
  const commitSpy = vi.spyOn(fixture.core.stack.context, 'commit').mockImplementation((...args) => {
    const result = commit(...args);
    committedAt = performance.now();
    return result;
  });
  return {
    reset() {
      // Samples already own their oracle. Do not retain settled requests a
      // second time through Vitest's argument, promise and result histories.
      poolSpy.mockClear();
      prepareSpy.mockClear();
      commitSpy.mockClear();
      prepared = undefined;
      selectionMs = 0;
      selectionCalls = 0;
      selectionDurationsMs.length = 0;
      prepareStarted = 0;
      committedAt = 0;
    },
    timing() {
      expect(committedAt).toBeGreaterThan(prepareStarted);
      return { contextMs: committedAt - prepareStarted, selectionMs, selectionCalls, selectionDurationsMs: [...selectionDurationsMs] };
    },
    read() {
      if (!prepared) throw new Error('Real Context prepare did not finish');
      if (size === undefined || expectedTuples === undefined) throw new Error('Retrieval corpus size is required');
      const trace = prepared.retrievalTrace;
      const digest = createHash('sha256')
        .update('sapilume-retrieval-eligibility-v1\0')
        .update(String(trace.cognitionWatermark))
        .update('\0')
        .update(String(trace.contextWatermark))
        .update('\0')
        .update(String(trace.deletionGeneration))
        .update('\0')
        .update(String(trace.evaluatedAtMs))
        .update('\0')
        .update(expectedTuples)
        .digest('hex');
      expect(trace.eligibilityDigest).toBe(digest);
      expect(trace.eligibleCount).toBe(size - 4);
      expect(trace.rejectionCounts).toEqual({ DELIVERY_DENIED: 1, INFLUENCE_NOT_RETRIEVAL: 1, NOT_YET_EFFECTIVE: 1, TEMPORALLY_EXPIRED: 1 });
      expect(prepared.selectionFrame?.candidates).toHaveLength(40);
      expect(prepared.items.length).toBeGreaterThan(0);
      expect(prepared.items.length).toBeLessThanOrEqual(20);
      // Check each time-bound digest independently, then compare stable business fields across arms.
      const { evaluatedAtMs: _time, eligibilityDigest: _digest, ...stableTrace } = trace;
      expect(prepared.selectionFrame?.evaluatedAtMs).toBe(trace.evaluatedAtMs);
      const { evaluatedAtMs: _frameTime, ...stableFrame } = prepared.selectionFrame!;
      expect(trace.relationState).toBe('USED');
      if (segmentInput().cell === 'T02') expect(trace.rerankState).toBe('DISABLED_FAILURE');
      if (/^R0[4-6]$/.test(segmentInput().cell)) {
        expect(trace.vectorState).toBe('USED');
        expect(trace.vectorCandidateCount).toBeGreaterThan(0);
        expect(trace.vectorReceipt?.dimension).toBe([384, 1536, 3072][Number(segmentInput().cell.slice(1)) - 4]);
      }
      expect(committedAt).toBeGreaterThan(prepareStarted);
      return {
        contextMs: committedAt - prepareStarted,
        selectionMs,
        selectionCalls,
        selectionDurationsMs: [...selectionDurationsMs],
        oracle: { trace: stableTrace, items: prepared.items, decisions: prepared.decisions, frame: stableFrame },
      };
    },
    close() {
      const errors: unknown[] = [];
      for (const spy of [commitSpy, prepareSpy, poolSpy]) {
        try {
          spy.mockRestore();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'Context observer cleanup failed');
    },
  };
}

function deliveryCounts(fixture: PerformanceCore) {
  const db = fixture.core.stack.db;
  const count = (table: string) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n;
  return { runs: count('ar_run_coordination_records'), exposures: count('ar_context_delivery_results'), packs: count('ct_context_packs') };
}

export async function measureRetrievalSegment(fixture: PerformanceCore, size: number) {
  const input = segmentInput();
  await settlePerformanceMaintenance(fixture);
  const before = corpusCut(fixture);
  const childPids = childProcessesByCommandFragment(process.pid, 'context-worker-entry.js').map((child) => child.pid);
  if (childPids.length === 0) throw new Error('Core Context worker did not start');
  writeFileSync(input.output + '.samples.jsonl', '', { flag: 'wx' });
  const observer = observeContext(fixture, size);
  const contentObserver = observeContentReads(fixture.core.stack.db);
  const receiver = fixture.agents.find((agent) => agent.agentType === 'codex')!;
  const resources = observeResources(childPids);
  let failure: unknown;
  const errors: unknown[] = [];
  fixture.core.stack.durableWorkRunner.start(250, { initialPass: false });
  try {
    for (let index = -input.warmups; index < input.samples; index++) {
      const counts = deliveryCounts(fixture);
      const callsBefore = fixture.transportCalls.length;
      observer.reset();
      contentObserver.reset();
      resources.reset();
      const pair = input.segment.endsWith('2') ? 2 : 1;
      const turn = `${input.cell}-${input.block}-${pair}-${index < 0 ? 'warmup' : 'sample'}-${Math.abs(index)}`;
      const start = performance.now();
      const delivery = await receiver.connector.deliverContext(
        { ...receiver.native, nativeTurnId: turn, taskText: 'Orchard irrigation policy', cwdHint: null },
        receiver.secret,
        new AbortController().signal,
      );
      const requestToCommitMs = performance.now() - start;
      expect(delivery.outcome, JSON.stringify(delivery)).toBe('PREPARED');
      expect(delivery.contextText).toContain('Orchard irrigation policy');
      expect(delivery.contextText!.length).toBeLessThanOrEqual(2200);
      const observation = observer.read();
      const reads = contentObserver.read();
      const remoteCalls = fixture.transportCalls.slice(callsBefore).map((call) => {
        const body = JSON.parse(call.body);
        if (input.cell === 'T02') {
          const candidates = body.candidates as { alias: string; text: string }[];
          expect(new Set(candidates.map((c) => c.alias)).size).toBe(candidates.length);
          for (const candidate of candidates) expect(candidate.alias).toMatch(/^r1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}$/);
          const ordinary = observation.oracle.frame.candidates.filter((candidate) => !candidate.protected);
          expect(candidates.map((candidate) => candidate.text)).toEqual(
            ordinary.map(
              (candidate) =>
                fixture.core.stack.db.get<{ statement: string }>('SELECT statement FROM cg_revisions WHERE cognitive_revision_id=?', candidate.revisionId)!
                  .statement,
            ),
          );
          body.candidates = candidates.map((candidate, index) => ({ ...candidate, alias: `candidate:${index}` }));
        }
        return { url: call.url, body };
      });
      expect(remoteCalls).toHaveLength(/^R0[4-6]$/.test(input.cell) || input.cell === 'T02' ? 1 : 0);
      expect(deliveryCounts(fixture)).toEqual({ runs: counts.runs + 1, exposures: counts.exposures + 1, packs: counts.packs + 1 });
      expect(fixture.core.stack.agentRuntime.findRun(delivery.runId!)?.agentRegistrationId).toBe(receiver.registrationId);
      expect(corpusCut(fixture)).toEqual(before);
      if (index >= 0) {
        const sample = {
          ordinal: index,
          requestToCommitMs,
          ...observation,
          oracle: { ...observation.oracle, remoteCalls },
          ...reads,
          maxEventLoopLagMs: resources.read().maxEventLoopLagMs,
          contextText: delivery.contextText,
        };
        appendFileSync(input.output + '.samples.jsonl', JSON.stringify(sample) + '\n');
      }
    }
    await resources.close();
  } catch (error) {
    failure = error;
    errors.push(error);
    throw error;
  } finally {
    for (const close of [() => resources.close(false), () => contentObserver.close(), () => observer.close()]) {
      try {
        await close();
      } catch (error) {
        if (errors.length === 0) failure = error;
        errors.push(error);
      }
    }
    try {
      writeFileSync(
        input.output,
        JSON.stringify(
          {
            schemaVersion: 1,
            identity: input.identity,
            cell: input.cell,
            block: input.block,
            segment: input.segment,
            platform: process.platform,
            arch: process.arch,
            node: process.version,
            // The completed sample log already owns every full oracle. Rehydrate
            // it after timing instead of retaining a second history during runs.
            samples: readFileSync(input.output + '.samples.jsonl', 'utf8')
              .split('\n')
              .filter((line) => line.length > 0)
              .map((line) => JSON.parse(line) as unknown),
            resources: resources.read(),
            requestedSamples: input.samples,
            status: errors.length === 0 ? 'COMPLETE' : 'FAILED',
            failure: failure instanceof Error ? failure.message : failure,
            failureKind: failure instanceof ChildRssLimitError ? 'CHILD_RSS_LIMIT' : errors.length === 0 ? null : 'OTHER',
          },
          null,
          2,
        ) + '\n',
        { flag: 'wx' },
      );
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'retrieval workload and observer cleanup failed');
  }
}

/** Commit times are observed after the outer real transaction succeeds, never before COMMIT. */
export function observeChainCommits(fixture: PerformanceCore) {
  type Write = { table: string; id: unknown };
  const db = fixture.core.stack.db;
  const committed: (Write & { atMs: number })[] = [];
  const frames: Write[][] = [];
  const executions: { operationId: string; atMs: number }[] = [];
  const execute = fixture.core.stack.cognition.executeClaim.bind(fixture.core.stack.cognition);
  const executeSpy = vi.spyOn(fixture.core.stack.cognition, 'executeClaim').mockImplementation((claim, signal) => {
    executions.push({ operationId: claim.workId, atMs: performance.now() });
    return execute(claim, signal);
  });
  const run = db.run.bind(db),
    transact = db.transaction.bind(db);
  const runSpy = vi.spyOn(db, 'run').mockImplementation((sql, ...parameters) => {
    const result = run(sql, ...parameters);
    const match = sql.match(/INSERT\s+INTO\s+(se_source_revisions|cg_operations|cg_revisions)\b/i);
    if (match && result.changes > 0) {
      const write = { table: match[1]!, id: parameters[0] };
      if (frames.length) frames.at(-1)!.push(write);
      else committed.push({ ...write, atMs: performance.now() });
    }
    return result;
  });
  const transactionSpy = vi.spyOn(db, 'transaction').mockImplementation((operation) => {
    const pending: Write[] = [];
    frames.push(pending);
    try {
      const result = transact(operation);
      frames.pop();
      if (frames.length) frames.at(-1)!.push(...pending);
      else {
        const atMs = performance.now();
        committed.push(...pending.map((write) => ({ ...write, atMs })));
      }
      return result;
    } catch (error) {
      frames.pop();
      throw error;
    }
  });
  return {
    committed,
    executions,
    close() {
      const errors: unknown[] = [];
      for (const spy of [executeSpy, transactionSpy, runSpy]) {
        try {
          spy.mockRestore();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'chain observer cleanup failed');
    },
  };
}

/** Map only generated identities whose owning rows are present; retain every semantic field. */
export function chainBusinessOracle(fixture: PerformanceCore, calls: readonly { body: string; response: unknown }[]) {
  const db = fixture.core.stack.db;
  const identities = new Map<string, string>();
  const bind = (actual: string, logical: string) => {
    if (identities.has(actual)) expect(identities.get(actual)).toBe(logical);
    else {
      expect([...identities.values()]).not.toContain(logical);
      identities.set(actual, logical);
    }
  };
  const turns = db.all<{
    source_revision_id: string;
    agent_registration_id: string;
    native_session_id: string;
    native_turn_id: string;
    event_kind: string;
    acceptance_seq: number;
    origin: string;
    permission_generation_observed: number;
    deletion_generation_observed: number;
  }>(
    `SELECT source_revision_id,agent_registration_id,native_session_id,native_turn_id,event_kind,acceptance_seq,origin,
    permission_generation_observed,deletion_generation_observed FROM se_connector_turns WHERE source_revision_id IS NOT NULL ORDER BY acceptance_seq`,
  );
  for (const turn of turns)
    bind(turn.source_revision_id, `source-revision:${turn.agent_registration_id}:${turn.native_session_id}:${turn.native_turn_id}:${turn.event_kind}`);
  const spanRows = db.all<{ evidence_span_id: string; source_revision_id: string; start_utf8_byte: number; end_utf8_byte: number }>(
    `SELECT span.evidence_span_id,evidence.source_revision_id,span.start_utf8_byte,span.end_utf8_byte FROM se_evidence_spans span JOIN
    se_evidence evidence USING(evidence_id) WHERE evidence.source_revision_id NOT LIKE 'perf-%' ORDER BY evidence.source_revision_id,
    span.start_utf8_byte,span.end_utf8_byte`,
  );
  for (const span of spanRows)
    bind(span.evidence_span_id, `${identities.get(span.source_revision_id) ?? span.source_revision_id}:span:${span.start_utf8_byte}:${span.end_utf8_byte}`);
  const operations = db.all<{
    operation_id: string;
    created_at_ms: number;
    state: string;
    retry_count: number;
    interpretation_rounds: number;
    failure_code: string | null;
  }>(
    `SELECT operation_id,created_at_ms,state,retry_count,interpretation_rounds,failure_code FROM cg_operations WHERE
    operation_id!='perf-operation' ORDER BY rowid`,
  );
  for (const [index, operation] of operations.entries()) bind(operation.operation_id, `operation:${index}`);
  const revisions = db.all<{ cognitive_revision_id: string; cognition_id: string; revision_no: number; [key: string]: unknown }>(
    `SELECT cognitive_revision_id,cognition_id,revision_no,statement,cognition_type,applicability_json,allowed_influence_json,temporal_validity,
    effective_from_ms,expires_at_ms,uncertainty,assertion_status,created_by_operation_id,lifecycle_state FROM cg_revisions WHERE
    cognitive_revision_id NOT LIKE 'perf-%' ORDER BY rowid`,
  );
  const cognitions = [...new Set(revisions.map((revision) => revision.cognition_id))];
  for (const [index, id] of cognitions.entries()) bind(id, `cognition:${index}`);
  for (const revision of revisions) bind(revision.cognitive_revision_id, `${identities.get(revision.cognition_id)}:revision:${revision.revision_no}`);
  const normalize = (value: unknown): unknown => {
    if (typeof value === 'string') return identities.get(value) ?? value;
    if (Array.isArray(value)) return value.map(normalize);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
    return value;
  };
  const modelCalls = calls.map((call) => {
    const body = JSON.parse(call.body) as Record<string, unknown>;
    const messages = body['messages'] as { role: string; content: string }[] | undefined;
    if (messages) {
      const user = messages.find((message) => message.role === 'user')!;
      const request = JSON.parse(user.content) as {
        requestId: string;
        referenceTimeMs: unknown;
        spans: { spanId: string; evidenceTime: { occurredAtMs: number | null; capturedAtMs: unknown; receivedAtMs: unknown } }[];
      };
      const [operationId, round] = request.requestId.split(':');
      const operation = operations.find((row) => row.operation_id === operationId);
      expect(operation, 'Model request must bind its real operation').toBeDefined();
      expect(request.referenceTimeMs).toBe(operation!.created_at_ms);
      request.referenceTimeMs = `created:${identities.get(operationId!)}`;
      request.requestId = `${identities.get(operationId!)}:${round}`;
      for (const span of request.spans) {
        const view = fixture.core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [span.spanId] }).spans[0]!;
        expect(view).toBeDefined();
        expect(span.evidenceTime).toEqual({ occurredAtMs: view.occurredAtMs, capturedAtMs: view.capturedAtMs, receivedAtMs: view.receivedAtMs });
        if (view.capturedAtMs !== null) expect(view.receivedAtMs).toBeGreaterThanOrEqual(view.capturedAtMs);
        span.evidenceTime.capturedAtMs = view.capturedAtMs === null ? null : `captured:${identities.get(span.spanId)}`;
        span.evidenceTime.receivedAtMs = `received:${identities.get(span.spanId)}`;
      }
      user.content = JSON.stringify(normalize(request));
    }
    const response = structuredClone(call.response) as { choices?: { message: { content: string } }[] };
    for (const choice of response.choices ?? []) choice.message.content = JSON.stringify(normalize(JSON.parse(choice.message.content)));
    return { request: normalize(body), response: normalize(response) };
  });
  const links = db.all(
    `SELECT cognitive_revision_id,evidence_span_id,source_revision_id,link_role,ordinal FROM cg_revision_evidence WHERE cognitive_revision_id
    NOT LIKE 'perf-%' ORDER BY rowid`,
  );
  const parents = db.all(
    `SELECT cognitive_revision_id,parent_revision_id,relation FROM cg_revision_parents WHERE cognitive_revision_id NOT LIKE 'perf-%' ORDER BY rowid`,
  );
  return normalize({ turns, revisions, links, parents, operations: operations.map(({ created_at_ms: _created, ...rest }) => rest), modelCalls });
}

/** Resolve the renderer's short revision reference through its actual owner row. */
export function normalizeDeliveredReferences(fixture: PerformanceCore, text: string | null) {
  if (text === null) return null;
  const revisions = fixture.core.stack.db.all<{ cognitive_revision_id: string; cognition_id: string; revision_no: number }>(
    "SELECT cognitive_revision_id,cognition_id,revision_no FROM cg_revisions WHERE cognitive_revision_id NOT LIKE 'perf-%' ORDER BY rowid",
  );
  const cognitions = [...new Set(revisions.map((row) => row.cognition_id))];
  const prefixes = revisions.map((row) => row.cognitive_revision_id.slice(0, 8));
  expect(new Set(prefixes).size).toBe(prefixes.length);
  return text.replace(/ref=([^\] ]+)/g, (original, ref: string) => {
    if (ref.startsWith('perf-')) return original;
    const row = revisions.find((revision) => revision.cognitive_revision_id.slice(0, 8) === ref);
    expect(row, 'Rendered reference must resolve to its real revision').toBeDefined();
    return `ref=cognition:${cognitions.indexOf(row!.cognition_id)}:revision:${row!.revision_no}`;
  });
}

export function observeResources(childPids = childProcessesByCommandFragment(process.pid, 'context-worker-entry.js').map((child) => child.pid)) {
  expect(childPids.length).toBeGreaterThan(0);
  let peakRss = 0;
  let peakMainRss = process.memoryUsage.rss();
  let rssSamples = 0;
  let rssError: unknown;
  let sampling = true;
  const monitor = (async () => {
    while (sampling) {
      try {
        peakMainRss = Math.max(peakMainRss, process.memoryUsage.rss());
        const pending = childPids.map((pid) => residentBytes(pid));
        let values: number[];
        try {
          values = await Promise.all(pending);
        } catch (error) {
          await Promise.allSettled(pending);
          throw error;
        }
        peakRss = Math.max(
          peakRss,
          values.reduce((sum, value) => sum + value, 0),
        );
        rssSamples++;
      } catch (error) {
        rssError = error;
        break;
      }
      if (sampling) await new Promise((resolve) => setTimeout(resolve, 25));
    }
  })();
  let lagMs = 0;
  let expectedTick = performance.now() + 5;
  const lagTimer = setInterval(() => {
    const now = performance.now();
    lagMs = Math.max(lagMs, now - expectedTick);
    expectedTick = now + 5;
  }, 5);
  return {
    reset() {
      lagMs = 0;
      expectedTick = performance.now() + 5;
    },
    read() {
      return { observed_peak_child_rss: peakRss, observed_peak_main_rss: peakMainRss, rssSamples, pollingIntervalMs: 25, maxEventLoopLagMs: lagMs };
    },
    async close(validate = true) {
      sampling = false;
      clearInterval(lagTimer);
      await monitor;
      if (validate) {
        if (rssError) throw rssError;
        expect(rssSamples).toBeGreaterThan(0);
        if (peakRss > 256 * 1024 * 1024) throw new ChildRssLimitError(peakRss);
      }
    },
  };
}
