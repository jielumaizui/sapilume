import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { CAPABILITY_APPLICABILITY_GUARD_CONTRACT } from '../../modules/action/applicability-guard-contract.js';
import {
  type ApplicabilityGuardCheck,
  ApplicabilityGuardCheckSchema,
  type ApplicabilityGuardKey,
  decodeGuardReceipt,
  encodeGuardReceipt,
  type GuardReservation,
  guardContextDigest,
} from '../../modules/action/applicability-guard-receipt.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { SqliteActionExecutionStore } from './action-execution-store.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const path of roots.splice(0).reverse()) rmSync(path, { recursive: true, force: true });
});
function check(executionId: string, cut = 'b'.repeat(64), offset = 0): ApplicabilityGuardCheck {
  const fields: ApplicabilityGuardKey = {
    executionId,
    rootRevisionDigest: 'a'.repeat(64),
    revisionDigest: 'c'.repeat(64),
    guardDigest: 'd'.repeat(64),
    inputCutDigest: 'e'.repeat(64),
    currentCutDigest: cut,
    selectorVersion: 'P6_TASK_QUERY_SELECTOR_V3',
    runtimeVersion: 'QUICKJS_JSON_PURE_V2',
    runtimeFingerprint: 'f'.repeat(64),
    guardContractVersion: CAPABILITY_APPLICABILITY_GUARD_CONTRACT,
    guardEnvelopeDigest: '1'.repeat(64),
    actualMethodInputDigest: '2'.repeat(64),
    invocationOffset: offset,
  };
  return { ...fields, key: guardContextDigest(fields) };
}
async function fixture() {
  const f = await startCapabilityLearningHttpFixture(roots, cores);
  await f.learn(await f.create());
  await f.generate();
  const db = f.core.stack.db;
  const store = new SqliteActionExecutionStore(db, new ReadModelStore(db), () => true);
  const claim = store.claimDue('MAINTENANCE', Date.now(), 1, 120000)[0]!;
  const nodeId = store.frozen(claim.workId)!.stepCursor,
    attemptNo = store.stepAttempt(claim);
  const reserve = (key = check(claim.workId), nowMs = Date.now(), maxMs = 1000) => {
    const expectedGeneration = store.guardState(claim.workId, nodeId, attemptNo, key).generation;
    const phase = { phase: 'GUARD' as const, check: key, expectedGeneration, token: randomUUID() };
    const result = store.reserveComputation(claim, nodeId, attemptNo, maxMs, nowMs, phase);
    expect(result.status).toBe('RESERVED');
    expect(result.reservation.phase).toBe('GUARD');
    return { phase, reservation: result.reservation as GuardReservation, key, nowMs };
  };
  const settle = (
    reservation: GuardReservation,
    elapsedMs: number | null,
    result: { verdict: 'APPLICABLE'; reasonCode: string } | null = null,
    nowMs = Date.now(),
    busy = false,
  ) => store.settleComputation(claim, nodeId, attemptNo, elapsedMs, { ...reservation, result, busy, nowMs });
  return { f, db, store, claim, nodeId, attemptNo, reserve, settle };
}

it('uses the real migrated step for idempotent GUARD CAS, root/child accumulation and independent BODY reservation', async () => {
  const f = await fixture();
  const one = f.reserve();
  expect(f.store.reserveComputation(f.claim, f.nodeId, f.attemptNo, 1000, one.nowMs, one.phase).status).toBe('ALREADY_RESERVED');
  expect(() => f.reserve(check(f.claim.workId, 'b'.repeat(64), 12))).toThrow('ACTION_COMPUTATION_RESERVATION_CONFLICT');
  expect(f.store.computationElapsedMs(f.claim.workId)).toBe(1000);
  f.settle(one.reservation, 12.1, { verdict: 'APPLICABLE', reasonCode: 'ROOT_INPUT' });
  f.settle(one.reservation, 1000);
  expect(f.store.computationElapsedMs(f.claim.workId)).toBe(13);
  const child = f.reserve(check(f.claim.workId, 'b'.repeat(64), 12));
  f.settle(child.reservation, 15.1, { verdict: 'APPLICABLE', reasonCode: 'CHILD_INPUT' });
  const body = f.store.reserveComputation(f.claim, f.nodeId, f.attemptNo, 1000, Date.now(), { phase: 'BODY' });
  expect(body.reservation).toEqual({ phase: 'BODY', reservedMs: 1000 });
  f.store.settleComputation(f.claim, f.nodeId, f.attemptNo, 20.25, { phase: 'BODY' });
  expect(f.store.computationElapsedMs(f.claim.workId)).toBe(49.25);
  expect(f.db.get('SELECT budget_compute_ms FROM ev_programme')).toEqual({ budget_compute_ms: 50 });
  expect(
    f.db.get(
      'SELECT result_json,result_ref FROM ac_execution_steps WHERE execution_id=? AND node_id=? AND attempt_no=?',
      f.claim.workId,
      f.nodeId,
      f.attemptNo,
    ),
  ).toEqual({ result_json: null, result_ref: null });
  expect(f.store.guardState(f.claim.workId, f.nodeId, f.attemptNo, one.key).scope?.result?.verdict).toBe('APPLICABLE');
});

it('binds PASS to every frozen key field without charging or reusing it across execution, revision, cut, runtime or input changes', async () => {
  const f = await fixture();
  const original = f.reserve();
  f.settle(original.reservation, 6.1, { verdict: 'APPLICABLE', reasonCode: 'EXACT_INPUT' });
  const { key: _key, ...fields } = original.key;
  const changes: readonly Partial<ApplicabilityGuardKey>[] = [
    { executionId: randomUUID() },
    { rootRevisionDigest: '3'.repeat(64) },
    { revisionDigest: '3'.repeat(64) },
    { guardDigest: '3'.repeat(64) },
    { inputCutDigest: '3'.repeat(64) },
    { currentCutDigest: '3'.repeat(64) },
    { selectorVersion: 'NEXT_SELECTOR' },
    { runtimeVersion: 'NEXT_RUNTIME' },
    { runtimeFingerprint: '3'.repeat(64) },
    { guardEnvelopeDigest: '3'.repeat(64) },
    { actualMethodInputDigest: '3'.repeat(64) },
    { invocationOffset: 12 },
  ];
  for (const change of changes) {
    const changed = { ...fields, ...change },
      next = { ...changed, key: guardContextDigest(changed) };
    const read = () => f.store.guardState(f.claim.workId, f.nodeId, f.attemptNo, next);
    if (change.executionId !== undefined) expect(read).toThrow('ACTION_GUARD_CONTEXT_INVALID');
    else expect(read().scope).toBeNull();
  }
  expect(ApplicabilityGuardCheckSchema.safeParse({ ...original.key, guardContractVersion: 'UNSUPPORTED_GUARD_CONTRACT' }).success).toBe(false);
  expect(f.store.guardState(f.claim.workId, f.nodeId, f.attemptNo, original.key).scope?.result?.verdict).toBe('APPLICABLE');
  expect(f.store.computationElapsedMs(f.claim.workId)).toBe(7);
});

it('preserves stored-token charges after claim loss, rejects late settlement and inherits exhausted attempts across BODY rows', async () => {
  const f = await fixture();
  const first = f.reserve();
  f.settle(first.reservation, 3.2);
  const second = f.reserve();
  f.db.run('UPDATE ac_executions SET claim_token=NULL,lease_until_ms=NULL WHERE execution_id=?', f.claim.workId);
  f.settle(second.reservation, 8.1, { verdict: 'APPLICABLE', reasonCode: 'STALE_CLAIM' });
  f.settle(first.reservation, 9000, { verdict: 'APPLICABLE', reasonCode: 'LATE' });
  expect(f.store.computationElapsedMs(f.claim.workId)).toBe(13);
  f.db.run(
    "INSERT INTO ac_execution_steps(execution_id,node_id,attempt_no,state,created_at_ms,updated_at_ms) VALUES(?,?,2,'READY',?,?)",
    f.claim.workId,
    f.nodeId,
    Date.now(),
    Date.now(),
  );
  expect(f.store.guardState(f.claim.workId, f.nodeId, 2, first.key)).toMatchObject({ generation: 0, pending: false, scope: { attempts: 2, result: null } });
  expect(f.store.guardState(f.claim.workId, f.nodeId, 2, check(f.claim.workId, 'c'.repeat(64))).scope).toBe(null);
});

it('retains earlier-cut costs and exact daily known/unknown facts through midnight, duplicate recovery and clock rollback', async () => {
  const f = await fixture();
  const day1 = Date.parse('2026-10-28T23:59:59Z'),
    day2 = day1 + 2000;
  const first = f.reserve(check(f.claim.workId), day1);
  f.settle(first.reservation, 1.5, null, day2);
  const second = f.reserve(check(f.claim.workId, 'c'.repeat(64)), day2);
  f.store.recoverGuardComputation(f.claim.workId, day2 + 5000);
  f.store.recoverGuardComputation(f.claim.workId, day2 + 5001);
  f.settle(second.reservation, 1, { verdict: 'APPLICABLE', reasonCode: 'LATE' }, day1);
  expect(f.store.computationElapsedMs(f.claim.workId)).toBe(1002);
  const row = f.db.get<{ guard_receipt_json: string }>(
    'SELECT guard_receipt_json FROM ac_execution_steps WHERE execution_id=? AND node_id=?',
    f.claim.workId,
    f.nodeId,
  )!;
  expect(decodeGuardReceipt(row.guard_receipt_json).days).toEqual([
    { day: '2026-10-28', knownMs: 2, unknown: false },
    { day: '2026-10-29', knownMs: 0, unknown: true },
  ]);
  expect(f.store.guardState(f.claim.workId, f.nodeId, f.attemptNo, second.key).scope).toMatchObject({ attempts: 1, result: null });
  expect(f.db.get('SELECT budget_compute_ms FROM ev_programme')).toEqual({ budget_compute_ms: 1000 });
});

it('does not consume a pure attempt on busy, but enforces the fixed five-second window and count boundary', async () => {
  const f = await fixture(),
    now = Date.now();
  const first = f.reserve(check(f.claim.workId), now);
  f.settle(first.reservation, 0, null, now, true);
  expect(f.store.guardState(f.claim.workId, f.nodeId, f.attemptNo, first.key).scope).toMatchObject({ attempts: 0, busyStartedAt: now, busyCount: 1 });
  expect(f.store.computationElapsedMs(f.claim.workId)).toBe(0);
  expect(() => f.reserve(first.key, now - 1)).toThrow('ACTION_GUARD_RUNTIME_BUSY_EXHAUSTED');
  expect(() => f.reserve(first.key, now + 5000)).toThrow('ACTION_GUARD_RUNTIME_BUSY_EXHAUSTED');
  const row = f.db.get<{ guard_receipt_json: string }>('SELECT guard_receipt_json FROM ac_execution_steps WHERE execution_id=?', f.claim.workId)!;
  const receipt = decodeGuardReceipt(row.guard_receipt_json);
  receipt.scopes[0]!.busyCount = 100;
  f.db.run('UPDATE ac_execution_steps SET guard_receipt_json=? WHERE execution_id=?', encodeGuardReceipt(receipt), f.claim.workId);
  expect(() => f.reserve(first.key, now + 10)).toThrow('ACTION_GUARD_RUNTIME_BUSY_EXHAUSTED');
});

it('fits two maximum bound keys and all eight daily charges into the fixed four-KiB receipt', () => {
  const make = (offset: number) => {
    const fields = { ...check(randomUUID(), 'f'.repeat(64), offset), selectorVersion: 'A'.repeat(128), runtimeVersion: 'B'.repeat(128) };
    const { key: _key, ...keyFields } = fields;
    return { ...keyFields, key: guardContextDigest(keyFields) };
  };
  const scopes = [0, 144].map((offset) => ({
    check: make(offset),
    attempts: 2,
    result: { verdict: 'APPLICABLE' as const, reasonCode: 'R'.repeat(64) },
    busyStartedAt: Number.MAX_SAFE_INTEGER,
    busyCount: 100,
  }));
  const days = Array.from({ length: 8 }, (_, index) => ({ day: `9999-12-${index + 10}`, knownMs: Number.MAX_SAFE_INTEGER, unknown: true }));
  const json = encodeGuardReceipt({ scopes, days, bodyStarted: true });
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(4096);
  expect(() => encodeGuardReceipt({ scopes, days: [...days, { day: '9999-12-31', knownMs: 0, unknown: true }], bodyStarted: true })).toThrow(
    'ACTION_GUARD_RECEIPT_INVALID',
  );
});

it.each([false, true])(
  'recovers a guard reservation with BODY started=%s without inventing actual cost or consuming an unstarted BODY retry',
  async (bodyStarted) => {
    const f = await fixture();
    const pending = f.reserve();
    expect(() => f.store.markMethodBody(f.claim)).toThrow('ACTION_GUARD_STILL_PENDING');
    if (bodyStarted) {
      f.settle(pending.reservation, 12.1, { verdict: 'APPLICABLE', reasonCode: 'INPUT_CHECKED' });
      f.store.markMethodBody(f.claim);
      f.store.reserveComputation(f.claim, f.nodeId, f.attemptNo, 1000, Date.now(), { phase: 'BODY' });
    }
    const now = Date.now();
    f.db.run('UPDATE ac_executions SET lease_until_ms=? WHERE execution_id=?', now - 1, f.claim.workId);
    expect(f.store.hasExpiredClaims(now)).toBe(true);
    expect(f.store.recoverExpired(now)).toBe(1);
    expect(f.store.recoverExpired(now)).toBe(0);
    expect(
      f.db.get(
        'SELECT state,guard_reservation_token,guard_charged_compute_ms FROM ac_execution_steps WHERE execution_id=? AND node_id=? AND attempt_no=?',
        f.claim.workId,
        f.nodeId,
        f.attemptNo,
      ),
    ).toEqual({ state: bodyStarted ? 'FAILED' : 'READY', guard_reservation_token: null, guard_charged_compute_ms: bodyStarted ? 13 : 1000 });
    const next = f.store.claimDue('MAINTENANCE', Date.now() + 1000, 1, 120000)[0]!;
    expect(f.store.stepAttempt(next)).toBe(bodyStarted ? 2 : 1);
    expect(f.store.guardState(f.claim.workId, f.nodeId, f.store.stepAttempt(next), pending.key).scope).toMatchObject({
      attempts: 1,
      result: bodyStarted ? { verdict: 'APPLICABLE', reasonCode: 'INPUT_CHECKED' } : null,
    });
    f.settle(pending.reservation, 1, { verdict: 'APPLICABLE', reasonCode: 'OLD_TOKEN' });
    expect(f.store.computationElapsedMs(f.claim.workId)).toBe(bodyStarted ? 1013 : 1000);
  },
);

it('retires a terminal pending guard through the original Action recovery owner without reopening it or inventing PASS', async () => {
  const f = await fixture();
  const pending = f.reserve();
  f.store.settleTerminal(f.claim, 'FAILED', 'TERMINATION_UNCONFIRMED');
  expect(f.store.hasExpiredClaims(Date.now())).toBe(true);
  const work = f.f.core.stack.action.work('MAINTENANCE');
  expect(work.recoverExpiredClaims(Date.now())).toBe(1);
  expect(work.recoverExpiredClaims(Date.now())).toBe(0);
  expect(f.db.get('SELECT state,failure_code,claim_token FROM ac_executions WHERE execution_id=?', f.claim.workId)).toEqual({
    state: 'FAILED',
    failure_code: 'TERMINATION_UNCONFIRMED',
    claim_token: null,
  });
  expect(f.store.computationElapsedMs(f.claim.workId)).toBe(pending.reservation.reservedMs);
  expect(f.store.guardState(f.claim.workId, f.nodeId, f.attemptNo, pending.key).scope).toMatchObject({ attempts: 1, result: null });
  f.settle(pending.reservation, 1, { verdict: 'APPLICABLE', reasonCode: 'LATE' });
  expect(f.store.computationElapsedMs(f.claim.workId)).toBe(pending.reservation.reservedMs);
  expect(
    f.db
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT 1 FROM ac_execution_steps AS step JOIN ac_executions AS execution USING(execution_id)
    WHERE step.guard_reservation_token IS NOT NULL AND execution.state NOT IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION') LIMIT 1`)
      .some((row) => row.detail.includes('ac_execution_steps_guard_pending')),
  ).toBe(true);
});
