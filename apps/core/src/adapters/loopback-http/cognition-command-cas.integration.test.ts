import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { seedCognitionFixture } from '../../test-support/cognition-fixture.mjs';
import { freePort, loopbackHttp } from '../../test-support/core-start-fixture.js';
import { judgmentHttpPayload, startJudgmentHttpFixture } from '../../test-support/judgment-http-fixture.js';
import { CODEX_AGENT_TYPE, CLAUDE_CODE_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import type { CognitionSubmitRequest } from '../../modules/cognition/cognition-contract.js';
import { JudgmentStandardPayloadV1Schema } from '../../modules/cognition/judgment-standard-contract.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import { SqliteCognitionRepository } from '../sqlite/cognition-repository.js';
import { BrowserCognitionCommandResponseSchema } from './contracts/workshop.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const f = await startJudgmentHttpFixture(
    roots,
    cores,
    {
      async request() {
        throw new Error('EXTERNAL_NETWORK_FORBIDDEN');
      },
    },
    async () => {
      throw new Error('REMOTE_MODEL_FORBIDDEN');
    },
  );
  const { core } = f;
  const userId = core.stack.userControl.getState().userId;
  const evidence = await commitFileFixture(core.stack.sourceEvidence, {
    importRequestId: randomUUID(),
    fileOriginId: randomUUID(),
    userId,
    mode: 'IMPORT_ONLY',
    displayName: 'synthetic.txt',
    permissionGeneration: 0,
    originalBytes: Buffer.from('Synthetic immutable basis for a cognition.'),
    target: null,
    receivedAtMs: Date.now(),
  });
  const repository = new SqliteCognitionRepository(core.stack.db, core.stack.readModelStore);
  const cognitionId = randomUUID(),
    revisionId = randomUUID();
  seedCognitionFixture({
    database: core.stack.db,
    repository,
    cognitionId,
    revisionId,
    statement: 'Original synthetic statement.',
    basisSpanRefs: [{ sourceId: evidence.sourceId, sourceRevisionId: evidence.sourceRevisionId, evidenceSpanId: evidence.evidenceSpanId }],
  });
  const request = (body: unknown) =>
    loopbackHttp({
      port: core.port,
      path: '/api/v1/cognition-commands',
      method: 'POST',
      headers: f.commandHeaders,
      body: JSON.stringify(body),
    });
  const submit = async (body: unknown) => {
    const result = await request(body);
    expect(result.status, result.body).toBe(200);
    return BrowserCognitionCommandResponseSchema.parse(JSON.parse(result.body));
  };
  const effects = () => ({
    revisions: core.stack.db.get<{ n: number }>('SELECT count(*) AS n FROM cg_revisions')!.n,
    receipts: core.stack.db.get<{ n: number }>('SELECT count(*) AS n FROM se_user_command_receipts')!.n,
    context: core.stack.db.get('SELECT context_watermark FROM cg_owner_state WHERE owner_id = 1'),
  });
  const seed = (id: string, revision = `revision-${id}`) =>
    seedCognitionFixture({
      database: core.stack.db,
      repository,
      cognitionId: id,
      revisionId: revision,
      statement: 'Additional synthetic statement.',
      basisSpanRefs: [{ sourceId: evidence.sourceId, sourceRevisionId: evidence.sourceRevisionId, evidenceSpanId: evidence.evidenceSpanId }],
    });
  const domain = (overrides: Partial<CognitionSubmitRequest> = {}): CognitionSubmitRequest => ({
    kind: 'CORRECT',
    channel: 'BROWSER',
    commandText: 'Corrected synthetic statement.',
    callerIdempotencyKey: randomUUID(),
    agentRegistrationId: null,
    targetHint: { kind: 'COGNITION_ID', cognitionId },
    ...overrides,
  });
  const settle = async (key: string) => {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    await expect.poll(() => core.stack.commandRouter.browserCommandReceipt(key)?.outcome).toBe('FINAL');
    return core.stack.commandRouter.browserCommandReceipt(key)!;
  };
  return { ...f, repository, cognitionId, revisionId, request, submit, effects, seed, domain, settle, evidence };
}

describe('direct Cognition intent and accepted-target replay through real HTTP and SQLite', () => {
  it('commits no-model exact quote claims with their target and terminal receipt', async () => {
    const { core, domain, evidence } = await fixture();
    const { db, cognition, durableWorkRunner, sourceEvidence } = core.stack;
    await expect.poll(() => sourceEvidence.exactQuoteIndexReadiness()).toBe('CURRENT');
    await durableWorkRunner.stop();

    const requests = ['first quote', 'second quote'].map((callerIdempotencyKey) =>
      domain({
        kind: 'DISTILL',
        commandText: 'Distill the synthetic basis.',
        callerIdempotencyKey,
        targetHint: { kind: 'EXACT_QUOTE', quote: 'Synthetic immutable basis' },
      }),
    );
    const accepted = requests.map((request) => cognition.submit(request));
    const states = new Map<string, Set<string>>();
    function observeCommit() {
      if (db.inTransaction) return;
      for (const { operationId } of accepted) {
        const row = db.get<{ state: string; claim_token: string | null }>('SELECT state, claim_token FROM cg_operations WHERE operation_id = ?', operationId)!;
        const observed = states.get(operationId) ?? new Set();
        observed.add(row.claim_token === null ? row.state : `${row.state} claimed`);
        states.set(operationId, observed);
      }
    }
    const transact = db.transaction.bind(db);
    const run = db.run.bind(db);
    const transactions = vi.spyOn(db, 'transaction').mockImplementation((operation) => {
      const value = transact(operation);
      observeCommit();
      return value;
    });
    const writes = vi.spyOn(db, 'run').mockImplementation((...parameters) => {
      const result = run(...parameters);
      observeCommit();
      return result;
    });
    try {
      for (const _command of accepted) await durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    } finally {
      transactions.mockRestore();
      writes.mockRestore();
    }

    for (const [index, receipt] of accepted.entries()) {
      expect(states.get(receipt.operationId)).toContain('blocked_model_setup');
      for (const state of states.get(receipt.operationId)!) expect(['received', 'blocked_model_setup']).toContain(state);
      expect(cognition.commandView(receipt.operationId)).toMatchObject({ finalResult: 'MODEL_SETUP_REQUIRED' });
      expect(cognition.submit(requests[index]!)).toEqual({ ...receipt, replayed: true });
    }
    expect(
      db.all(
        `SELECT source_revision_id, source_id FROM cg_triggers AS trigger
        JOIN cg_operations USING (trigger_id) WHERE operation_id IN (?, ?)`,
        ...accepted.map(({ operationId }) => operationId),
      ),
    ).toEqual(accepted.map(() => ({ source_revision_id: evidence.sourceRevisionId, source_id: evidence.sourceId })));
  });

  it.each(['CORRECT', 'FORGET'] as const)(
    'keeps a stale explicit %s target and returns durable conflict without replacing the current head',
    async (operation) => {
      const f = await fixture();
      const control = await f.submit({
        operation: 'CORRECT',
        commandText: 'New valid statement.',
        cognitionId: f.cognitionId,
        expectedRevisionId: f.revisionId,
        idempotencyKey: randomUUID(),
      });
      expect(control.finalResult).toBe('SAVED');
      const current = f.repository.getCurrentHead(f.cognitionId)!;
      expect(current.revisionId).not.toBe(f.revisionId);
      const before = f.effects();
      const stale = await f.submit({
        operation,
        commandText: 'Stale UI statement.',
        cognitionId: f.cognitionId,
        expectedRevisionId: f.revisionId,
        idempotencyKey: randomUUID(),
      });
      expect(stale).toMatchObject({ outcome: 'FINAL', finalResult: 'CONFLICT_RETRY_REQUIRED', detailCode: 'COGNITION_HEAD_MOVED' });
      expect(f.repository.findCommandByOperationId(stale.operationId!)?.targetHint).toMatchObject({ expectedRevisionId: f.revisionId });
      expect(f.repository.getCurrentHead(f.cognitionId)).toEqual(current);
      expect(f.effects()).toEqual(before);
      expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
    },
  );

  it.each(['CORRECT', 'FORGET'] as const)('persists missing %s targets with both omitted and explicit expected', async (operation) => {
    for (const expectedRevisionId of [undefined, 'caller-expected-revision']) {
      const f = await fixture();
      const request = {
        operation,
        commandText: 'Synthetic correction.',
        cognitionId: 'absent-cognition',
        expectedRevisionId,
        idempotencyKey: randomUUID(),
      };
      const result = await f.submit(request);
      expect(result).toMatchObject({ outcome: 'FINAL', finalResult: 'NEEDS_TARGET' });
      expect(await f.submit(request)).toEqual(result);
      const command = f.repository.findCommandByOperationId(result.operationId!)!;
      expect(command.targetHint).toEqual({
        kind: 'COGNITION_ID',
        cognitionId: 'absent-cognition',
        ...(expectedRevisionId === undefined ? {} : { expectedRevisionId }),
      });
      expect(command.targetCognitionId).toBeNull();
      expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
    }
  });

  it('rejects a changed explicit accepted revision while preserving omission and exact accepted replay', async () => {
    const f = await fixture();
    const command = {
      operation: 'CORRECT',
      commandText: 'Corrected synthetic statement.',
      cognitionId: f.cognitionId,
      expectedRevisionId: f.revisionId,
      idempotencyKey: randomUUID(),
    };
    const first = await f.submit(command);
    expect(first.finalResult).toBe('SAVED');
    const before = f.effects();
    expect(await f.submit({ ...command, expectedRevisionId: undefined })).toEqual(first);
    expect(await f.submit(command)).toEqual(first);
    const moved = await f.request({ ...command, expectedRevisionId: f.repository.getCurrentHead(f.cognitionId)!.revisionId });
    expect(moved.status, moved.body).toBe(409);
    expect(JSON.parse(moved.body)).toMatchObject({ error: { code: 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT' } });
    expect(f.effects()).toEqual(before);
    expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_explicit_commands WHERE caller_idempotency_key = ?', command.idempotencyKey)).toEqual({ n: 1 });
  });
});

describe('accepted direct intent across execution, restart and platform composition', () => {
  it.each(['CORRECT', 'FORGET'] as const)('captures an omitted %s head once and rejects movement before execution', async (kind) => {
    const f = await fixture();
    const compiledRepository = await import('../../../dist/adapters/sqlite/cognition-repository.js');
    const read = vi.spyOn(compiledRepository.SqliteCognitionRepository.prototype, 'getCurrentHead');
    const request = f.domain({ kind });
    const accepted = f.core.stack.cognition.submit(request);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockClear();
    expect(f.core.stack.cognition.submit(request)).toEqual({ ...accepted, replayed: true });
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    const head = f.repository.getCurrentHead(f.cognitionId)!;
    const nextId = randomUUID();
    f.repository.transact(() => {
      f.repository.insertRevisionSuccessor({
        ...head,
        createdByOperationId: `operation-${f.cognitionId}`,
        revisionId: nextId,
        revisionNo: head.revisionNo + 1,
        parentRevisionId: head.revisionId,
        parentRelation: 'REVISES',
        revisionLifecycle: 'ACTIVE',
        createdAtMs: Date.now(),
        basisSpanRefs: f.repository.listRevisionEvidenceRefs(head.revisionId).filter((ref) => ref.linkRole === 'BASIS'),
        supportSpanRefs: [],
      });
      expect(f.repository.compareAndSwapHead(f.cognitionId, head.revisionId, nextId)).toBe(true);
    });
    const before = f.effects();
    expect(await f.settle(request.callerIdempotencyKey)).toMatchObject({ finalResult: 'CONFLICT_RETRY_REQUIRED', detailCode: 'COGNITION_HEAD_MOVED' });
    expect(f.effects()).toEqual(before);
    expect(f.repository.getCurrentHead(f.cognitionId)!.revisionId).toBe(nextId);
  });

  it.each(['CORRECT', 'FORGET'] as const)('keeps a newly visible missing target and a withdrawn %s target unresolved after admission', async (kind) => {
    const f = await fixture();
    for (const missing of [true, false]) {
      const id = missing ? 'appears-later' : f.cognitionId,
        revision = missing ? 'appears-revision' : f.revisionId;
      if (!missing) expect(f.repository.compareAndSwapHead(id, revision, revision, 'WITHDRAWN')).toBe(true);
      const request = f.domain({ kind, targetHint: { kind: 'COGNITION_ID', cognitionId: id, expectedRevisionId: revision } });
      const accepted = f.core.stack.cognition.submit(request);
      expect(f.repository.findCommandByOperationId(accepted.operationId)!.targetCognitionId).toBeNull();
      if (missing) f.seed(id, revision);

      const before = f.effects();
      expect(await f.settle(request.callerIdempotencyKey)).toMatchObject({ finalResult: 'NEEDS_TARGET', detailCode: 'COGNITION_HEAD_UNRESOLVED' });
      expect(f.effects()).toEqual(before);
      expect(f.repository.getCurrentHead(id)!.revisionId).toBe(revision);
    }
  });

  it('preserves withdrawal priority and replays the original successful FORGET without creating work', async () => {
    const f = await fixture();
    const request = { operation: 'FORGET', commandText: 'Withdraw.', cognitionId: f.cognitionId, idempotencyKey: randomUUID() };
    const accepted = await f.submit(request);
    expect(accepted.finalResult).toBe('SAVED');
    const before = f.effects();
    expect(await f.submit(request)).toEqual(accepted);
    for (const operation of ['CORRECT', 'FORGET'])
      for (const expectedRevisionId of [undefined, f.revisionId]) {
        const unavailable = await f.submit({ ...request, operation, expectedRevisionId, idempotencyKey: randomUUID() });
        expect(unavailable.finalResult).toBe('NEEDS_TARGET');
      }
    expect(f.effects()).toEqual(before);
  });

  it('rejects changed request tuples, normalizes equivalent text, and retains the original digest after redaction', async () => {
    const f = await fixture();
    f.core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO', remoteAttemptBudget: 0 });
    const request = f.domain({ useForEvolution: true });
    const accepted = f.core.stack.cognition.submit(request);
    expect(await f.settle(request.callerIdempotencyKey)).toMatchObject({ finalResult: 'SAVED' });
    const row = f.repository.findCommandByOperationId(accepted.operationId)!;
    expect(row.commandText).toBe('');
    expect(row.targetHint).toEqual({ kind: 'COGNITION_ID', cognitionId: f.cognitionId, expectedRevisionId: f.revisionId });
    const before = f.effects();
    const digest = f.repository.getOperation(accepted.operationId)!.inputDigest;
    for (const change of [
      { kind: 'FORGET', useForEvolution: false },
      { commandText: 'Different statement' },
      { targetHint: { kind: 'COGNITION_ID', cognitionId: 'another-target' } },
      { targetHint: { kind: 'COGNITION_ID', cognitionId: f.cognitionId, expectedRevisionId: 'different-revision' } },
      { useForEvolution: false },
    ])
      expect(() => f.core.stack.cognition.submit({ ...request, ...change })).toThrow(
        expect.objectContaining({ code: 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT' }),
      );
    for (const targetHint of [request.targetHint, { kind: 'COGNITION_ID', cognitionId: f.cognitionId, expectedRevisionId: f.revisionId }])
      expect(f.core.stack.cognition.submit({ ...request, targetHint, commandText: '  Corrected synthetic statement.  ' })).toEqual({
        ...accepted,
        replayed: true,
      });
    expect(f.effects()).toEqual(before);
    expect(f.repository.getOperation(accepted.operationId)!.inputDigest).toBe(digest);
    expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_explicit_commands')).toEqual({ n: 1 });
  });

  it('reopens SQLite with the accepted target, original digest, pending work and unresolved binding intact', async () => {
    const f = await fixture();
    const acceptedRequest = f.domain({ targetHint: { kind: 'COGNITION_ID', cognitionId: f.cognitionId, expectedRevisionId: f.revisionId } });
    const accepted = f.core.stack.cognition.submit(acceptedRequest);
    const missingRequest = f.domain({ targetHint: { kind: 'COGNITION_ID', cognitionId: 'missing-on-restart', expectedRevisionId: 'missing-revision' } });
    const missing = f.core.stack.cognition.submit(missingRequest);
    const digest = f.repository.getOperation(accepted.operationId)!.inputDigest;
    await f.core.close();
    cores.splice(cores.indexOf(f.core), 1);
    const { startCore } = await import('../../../dist/composition/root.js');
    const reopened = (await startCore({
      dataDir: f.platform.defaultDataDir(),
      uiDir: join(dirname(f.platform.defaultDataDir()), 'ui'),
      platform: f.platform,
      port: await freePort(),
      autoOpen: false,
      ...ISOLATED_AGENT_PROBES,
    })) as unknown as RunningCore;
    cores.push(reopened);
    for (const targetHint of [{ kind: 'COGNITION_ID', cognitionId: f.cognitionId }, acceptedRequest.targetHint])
      expect(reopened.stack.cognition.submit({ ...acceptedRequest, targetHint })).toEqual({ ...accepted, replayed: true });
    expect(() =>
      reopened.stack.cognition.submit({
        ...acceptedRequest,
        targetHint: { kind: 'COGNITION_ID', cognitionId: f.cognitionId, expectedRevisionId: 'unrecoverable-old-caller-revision' },
      }),
    ).toThrow(expect.objectContaining({ code: 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT' }));
    expect(reopened.stack.cognition.submit(missingRequest)).toEqual({ ...missing, replayed: true });
    await reopened.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    await expect.poll(() => reopened.stack.cognition.commandView(accepted.operationId)?.finalResult).toBe('SAVED');
    await expect.poll(() => reopened.stack.cognition.commandView(missing.operationId)?.finalResult).toBe('NEEDS_TARGET');
    expect(reopened.stack.db.get('SELECT input_digest FROM cg_operations WHERE operation_id = ?', accepted.operationId)).toEqual({ input_digest: digest });
    expect(reopened.stack.db.get('SELECT target_cognition_id FROM cg_explicit_commands WHERE command_id = ?', missing.commandId)).toEqual({
      target_cognition_id: null,
    });
    expect(reopened.stack.db.get('SELECT count(*) AS n FROM cg_explicit_commands')).toEqual({ n: 2 });
    expect(reopened.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it.each(['darwin', 'win32'] as const)(
    'isolates typed replay/busy rejections while retaining valid admissions with the %s publisher and real SQLite',
    async (platform) => {
      const f = await fixture();
      f.seed('target-b');
      f.seed('target-c');
      const { createCognitionForegroundPublisher } = await import('../../../dist/composition/cognition-foreground-publisher-composition.js');
      const publisher = createCognitionForegroundPublisher(f.core.stack.cognition as never, f.core.stack.db, platform);
      const original = f.domain({ targetHint: { kind: 'COGNITION_ID', cognitionId: 'target-b' } });
      const existing = f.core.stack.cognition.submit(original);
      const a = f.domain(),
        c = f.domain({ targetHint: { kind: 'COGNITION_ID', cognitionId: 'target-c' } }),
        unresolved = f.domain({ targetHint: { kind: 'COGNITION_ID', cognitionId: 'missing' } });
      const outcomes = await Promise.allSettled([
        publisher.admit(a),
        publisher.admit({ ...original, commandText: 'Changed input' }),
        publisher.admit(c),
        publisher.admit({ ...a, callerIdempotencyKey: randomUUID() }),
        publisher.admit(unresolved),
        publisher.admit(original),
      ]);
      expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
      expect(outcomes[1]).toMatchObject({ reason: { code: 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT' } });
      expect(outcomes[3]).toMatchObject({ reason: { code: 'COGNITION_TARGET_BUSY' } });
      expect(outcomes[5]).toMatchObject({ value: { ...existing, replayed: true } });
      expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_explicit_commands')).toEqual({ n: 4 });
      expect(await publisher.admit(original)).toMatchObject({ ...existing, replayed: true });
      expect(await f.settle(a.callerIdempotencyKey)).toMatchObject({ finalResult: 'SAVED' });
      expect(await f.settle(c.callerIdempotencyKey)).toMatchObject({ finalResult: 'SAVED' });
      expect(await f.settle(unresolved.callerIdempotencyKey)).toMatchObject({ finalResult: 'NEEDS_TARGET' });
      expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
    },
  );

  it('rejects generic matching structured corrections, keeps stale conflict priority, and preserves the dedicated correction entry', async () => {
    const f = await fixture();
    f.core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    const create = {
      commandId: randomUUID(),
      normativeText: 'I check maintenance history and exit cost when choosing dependencies.',
      payload: JudgmentStandardPayloadV1Schema.parse(judgmentHttpPayload),
      temporalValidity: { kind: 'STANDING' } as const,
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    };
    const created = f.core.stack.judgmentStandards.create(create).standard;
    const request = {
      operation: 'CORRECT',
      commandText: 'A generic replacement.',
      cognitionId: created.cognitionId,
      expectedRevisionId: created.revisionId,
      idempotencyKey: randomUUID(),
    };
    expect((await f.request(request)).status).toBe(400);
    const before = f.effects();
    expect(await f.submit({ ...request, expectedRevisionId: 'stale-revision', idempotencyKey: randomUUID() })).toMatchObject({
      finalResult: 'CONFLICT_RETRY_REQUIRED',
    });
    expect(f.effects()).toEqual(before);
    const corrected = f.core.stack.judgmentStandards.correct({
      ...create,
      commandId: randomUUID(),
      cognitionId: created.cognitionId,
      expectedRevisionId: created.revisionId,
      relation: 'SUPERSEDES',
      normativeText: 'I check two release cycles and exit cost when choosing dependencies.',
    });
    expect(corrected.standard.revisionNo).toBe(2);
    // Fault seam: represent a persisted generic command accepted before its structured payload was visible.
    // First admission guards above remain tested normally; execution reads the real stored payload.
    const compiledRepository = await import('../../../dist/adapters/sqlite/cognition-repository.js');
    const guard = vi.spyOn(compiledRepository.SqliteCognitionRepository.prototype, 'hasJudgmentStandardPayload').mockReturnValueOnce(false);
    const pendingRequest = f.domain({
      targetHint: { kind: 'COGNITION_ID', cognitionId: created.cognitionId, expectedRevisionId: corrected.standard.revisionId },
    });
    f.core.stack.cognition.submit(pendingRequest);
    guard.mockRestore();
    const beforeExecution = f.effects();
    expect(await f.settle(pendingRequest.callerIdempotencyKey)).toMatchObject({
      finalResult: 'NEEDS_TARGET',
      detailCode: 'JUDGMENT_STANDARD_CORRECTION_REQUIRED',
      userAction: { en: 'Use the judgment standard editor to revise this structured standard.' },
    });
    expect(f.effects()).toEqual(beforeExecution);
  });
});

it('binds model purpose and exact Agent to accepted keys while retaining channel separation', async () => {
  const f = await fixture();
  await f.core.stack.durableWorkRunner.withClaimsSuspended(async () => {
    const request = f.domain({ kind: 'DISTILL', targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [f.evidence.evidenceSpanId] } });
    const accepted = f.core.stack.cognition.submit(request);
    expect(() => f.core.stack.cognition.submit({ ...request, modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION' })).toThrow(
      expect.objectContaining({ code: 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT' }),
    );
    const first = f.core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE)!,
      second = f.core.stack.userControl.getPrimaryAgentConnection(CLAUDE_CODE_AGENT_TYPE)!;
    const connector = { ...request, channel: 'MCP' as const, agentRegistrationId: first.agentRegistrationId };
    const other = f.core.stack.cognition.submit(connector);
    expect(other.operationId).not.toBe(accepted.operationId);
    expect(() => f.core.stack.cognition.submit({ ...connector, agentRegistrationId: second.agentRegistrationId })).toThrow(
      expect.objectContaining({ code: 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT' }),
    );
    expect(f.core.stack.cognition.submit(connector)).toEqual({ ...other, replayed: true });
    expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_explicit_commands WHERE caller_idempotency_key = ?', request.callerIdempotencyKey)).toEqual({
      n: 2,
    });
  });
});

it('deduplicates simultaneous real HTTP submissions and independently rejects changed simultaneous input', async () => {
  const f = await fixture();
  const request = {
    operation: 'CORRECT',
    commandText: 'Identical concurrent correction.',
    cognitionId: f.cognitionId,
    expectedRevisionId: f.revisionId,
    idempotencyKey: randomUUID(),
  };
  const same = await Promise.all([f.request(request), f.request(request)]);
  expect(same.map((r) => r.status)).toEqual([200, 200]);
  expect(JSON.parse(same[0]!.body).operationId).toBe(JSON.parse(same[1]!.body).operationId);
  const next = { ...request, expectedRevisionId: f.repository.getCurrentHead(f.cognitionId)!.revisionId, idempotencyKey: randomUUID() };
  const changed = await Promise.all([f.request({ ...next, commandText: 'Concurrent choice A.' }), f.request({ ...next, commandText: 'Concurrent choice B.' })]);
  expect(changed.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(JSON.parse(changed.find((r) => r.status === 409)!.body)).toMatchObject({ error: { code: 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT' } });
  expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_explicit_commands')).toEqual({ n: 2 });
  expect(f.core.stack.db.get('SELECT count(*) AS n FROM cg_revisions')).toEqual({ n: 3 });
  expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
});
