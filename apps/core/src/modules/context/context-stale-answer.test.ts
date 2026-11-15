import { afterEach, expect, it, vi } from 'vitest';
import { SqliteAgentRuntimeRepository } from '../../adapters/sqlite/agent-runtime-repository.js';
import { closeContextOwnerFixtures, harness, noEvaluation, request } from '../../test-support/context-owner-fixture.js';
import { AgentRuntime } from '../agent-runtime/agent-runtime.js';
import { type ContextDependencies, type PreparedContextPack } from './context-contract.js';
import { ContextCommitRejected, ContextDeadlineExceeded, ContextIndexStale } from './context-errors.js';

import { CONTEXT_LIMIT_NOTICE, CONTEXT_LIST_HEADER } from './context-policy-selection.js';
import { renderContextLine } from './context-selection-renderer.js';
import { revision, structuredStandard } from './global-context-fixtures.js';

afterEach(() => {
  closeContextOwnerFixtures();
  vi.restoreAllMocks();
});

function qaPort(current: () => boolean): ContextDependencies['evidenceAnswer'] {
  return {
    ...noEvaluation,
    answer: async (input) =>
      input.candidates.length === 0
        ? { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'NO_EVIDENCE' }
        : {
            kind: 'ANSWER',
            claims: [{ text: 'Synthetic source x', evidenceSpanIds: ['span-1'] }],
            qualificationId: 'qualification-test',
            bindingDigest: 'b'.repeat(64),
            retrievalMode: 'L1V0N0R0',
            permissionId: 'evidence-grant',
            permissionGeneration: 1,
          },
    qualify: async () => undefined,
    status: () => ({ state: 'QUALIFIED', qualifiedModes: 1, executableModes: 1, modelIdentityKind: 'IMMUTABLE_REVISION', expiresAtMs: null }),
    isCurrent: (value) => value.kind === 'EVIDENCE_LIST_ONLY' || current(),
    listOnlyByUserChoice: () => true,
  };
}

it.each([false, true])('preserves canonical qualifiers through actual 2200-byte Agent delivery and replay (stale=%s)', async (stale) => {
  let current = true;
  const evidenceAnswer = qaPort(() => current);
  const fixture = harness(evidenceAnswer);
  const candidate = revision('qualified', {
    type: 'WorldClaim',
    statement: 'blue deployment policy',
    applicability: {
      summary: '限定范围',
      activities: ['仅在测试环境'],
      objects: ['不得用于退款'],
      toolsTechnologies: [],
      environments: [],
      audiences: [],
    },
    uncertainty: 0.7,
    assertion: 'SOURCE_ASSERTED_UNVERIFIED',
    provenanceHealth: 'DEGRADED',
    conflictNotice: 'CONFLICTING_CURRENT_COGNITION',
  });
  fixture.setRevisions([candidate]);
  const prepare = fixture.context.prepare.bind(fixture.context);
  let before = '';
  const spy = vi.spyOn(fixture.context, 'prepare').mockImplementation(async (input) => {
    const pack = await prepare(input);
    before = pack.renderedContent;
    if (stale) current = false;
    return pack;
  });
  try {
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(fixture.database), fixture.context, 1500, () => ({
      conversationCaptureGeneration: 0,
      eligible: true,
      contextPermissionGeneration: 3,
      deletionGenerationObserved: 0,
    }));
    const input = { ...request({ outputBudgetChars: 2200 }), conversationCaptureGeneration: 0, turnId: 'turn-1' };
    const delivery = await runtime.requestContextForRun(input, () => 'ALLOWED');
    expect(delivery).toHaveProperty('content');
    if (!('content' in delivery) || delivery.content === null) throw new Error('Expected committed Context delivery');
    expect(before).toContain(renderContextLine(candidate));
    expect(delivery.content).toContain(renderContextLine(candidate));
    expect(delivery.content.includes('Sapilume evidence answer:')).toBe(!stale);
    expect(Buffer.byteLength(delivery.content, 'utf8')).toBeLessThanOrEqual(2200);
    const frozen = fixture.context.readFrozen({
      runId: delivery.record.runId,
      nativeTurnId: input.nativeTurnId,
      packIdentity: delivery.delivery.contextPackIdentity!,
    });
    expect(frozen?.content).toBe(delivery.content);
    const replay = await runtime.requestContextForRun(input, () => 'ALLOWED');
    expect(replay).toHaveProperty('content', delivery.content);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(fixture.database.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

function commitObserved(fixture: ReturnType<typeof harness>, prepared: PreparedContextPack): PreparedContextPack {
  let result: PreparedContextPack | undefined;
  expect(() => {
    result = fixture.context.commit(prepared, (current) => current);
  }).not.toThrow();
  expect(result).toBeDefined();
  return result!;
}

function assertFrozen(fixture: ReturnType<typeof harness>, committed: PreparedContextPack) {
  expect(fixture.context.readFrozen({ runId: committed.runId, nativeTurnId: committed.request.nativeTurnId, packIdentity: committed.packIdentity })).toEqual({
    packIdentity: committed.packIdentity,
    content: committed.renderedContent,
    truncated: committed.truncated,
  });
  const explanation = fixture.context.explain({ packId: committed.packId });
  expect(explanation).toMatchObject({ evidenceAnswer: committed.evidenceAnswer, truncated: committed.truncated });
  for (const entry of committed.selectionFrame!.candidates) {
    expect(entry.selected).toBe(committed.items.some((item) => item.revisionId === entry.revisionId));
    expect(entry.renderedLine).toBe(entry.selected);
    expect(explanation!.decisions.find((decision) => decision.revisionId === entry.revisionId)?.delivery).toEqual(
      entry.selected ? { renderedLine: entry.renderedLine, usedForQa: entry.usedForQa } : null,
    );
  }
  const metadata = JSON.parse(
    fixture.database.get<{ metadata_json: string }>('SELECT metadata_json FROM ct_context_selection_frames WHERE pack_id=?', committed.packId)!.metadata_json,
  );
  expect(metadata.candidates).toEqual(committed.selectionFrame!.candidates);
  expect(fixture.database.get('SELECT count(*) AS n FROM ct_context_evidence_answer_claims WHERE pack_id=?', committed.packId)).toEqual({ n: 0 });
  expect(fixture.database.get('SELECT count(*) AS n FROM ct_context_evidence_answer_citations WHERE pack_id=?', committed.packId)).toEqual({ n: 0 });
  expect(fixture.database.all('PRAGMA foreign_key_check')).toEqual([]);
}

it.each(['ASCII condition', '中文限定🧭'])('keeps complete lines at exact UTF-8 fit and one byte below: %s', async (condition) => {
  const candidate = revision('budget', {
    statement: 'blue policy ' + 'detail '.repeat(12),
    applicability: {
      summary: condition,
      activities: [condition],
      objects: [],
      toolsTechnologies: [],
      environments: [],
      audiences: [],
    },
  });
  const body = CONTEXT_LIST_HEADER + renderContextLine(candidate);
  const bytes = Buffer.byteLength(body, 'utf8');
  expect(bytes).toBeGreaterThan(256);
  for (const deficit of [0, 1]) {
    const fixture = harness(qaPort(() => false));
    fixture.setRevisions([candidate]);
    const prepared = await fixture.context.prepare(request({ outputBudgetChars: bytes - deficit }));
    const committed = commitObserved(fixture, prepared);
    expect(committed.renderedContent).toBe(deficit === 0 ? body : CONTEXT_LIMIT_NOTICE);
    expect(committed.items.map((item) => item.revisionId)).toEqual(deficit === 0 ? ['budget'] : []);
    expect(committed.evidenceAnswer).toEqual({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: deficit === 0 ? 'OUTPUT_BUDGET' : 'NO_EVIDENCE' });
    expect(committed.truncated).toBe(true);
    expect(Buffer.byteLength(committed.renderedContent, 'utf8')).toBeLessThanOrEqual(bytes - deficit);
    assertFrozen(fixture, committed);
  }
});

it.each([100, 75, 50] as const)('retains protected anchors and whole optional items at %s percent', async (optionalBudgetPercent) => {
  const candidates = [
    revision('protected', { statement: 'blue policy protected 中文🧭' }),
    ...['opt-a', 'opt-b', 'opt-c', 'opt-d'].map((id) => revision(id, { type: 'WorldClaim' })),
  ];
  const fixture = harness(qaPort(() => false));
  fixture.setRevisions(candidates);
  const prepared = await fixture.context.prepare(request({ optionalBudgetPercent }));
  const current = commitObserved(fixture, prepared);
  expect(current.items.map((item) => item.revisionId)).toEqual(['protected', ...['opt-a', 'opt-b', 'opt-c', 'opt-d'].slice(0, optionalBudgetPercent / 25)]);
  for (const candidate of candidates)
    expect(current.renderedContent.includes(renderContextLine(candidate))).toBe(current.items.some((item) => item.revisionId === candidate.revisionId));
  expect(current.truncated).toBe(optionalBudgetPercent < 100);
  expect(Buffer.byteLength(current.renderedContent, 'utf8')).toBeLessThanOrEqual(2200);
  assertFrozen(fixture, current);
});

it.each([
  ['expires-before', { kind: 'EXPIRES_AT', expiresAtMs: 1700000000000 }, 1699999999999, true],
  ['expires-at', { kind: 'EXPIRES_AT', expiresAtMs: 1700000000000 }, 1700000000000, false],
  ['during-before', { kind: 'EFFECTIVE_DURING', effectiveFromMs: 1700000000000, expiresAtMs: 1700000000100 }, 1699999999999, false],
  ['during-start', { kind: 'EFFECTIVE_DURING', effectiveFromMs: 1700000000000, expiresAtMs: 1700000000100 }, 1700000000000, true],
  ['during-last', { kind: 'EFFECTIVE_DURING', effectiveFromMs: 1700000000000, expiresAtMs: 1700000000100 }, 1700000000099, true],
  ['during-end', { kind: 'EFFECTIVE_DURING', effectiveFromMs: 1700000000000, expiresAtMs: 1700000000100 }, 1700000000100, false],
] as const)('preserves time qualifiers and actual SQLite eligibility at %s', async (_name, temporalValidity, now, eligible) => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const fixture = harness(qaPort(() => false));
  const candidate = revision('temporal', { temporalValidity });
  fixture.setRevisions([candidate]);
  fixture.setNow(now);
  const prepared = await fixture.context.prepare(request());
  const current = commitObserved(fixture, prepared);
  expect(current.renderedContent).toBe(eligible ? CONTEXT_LIST_HEADER + renderContextLine(candidate) : '');
  expect(current.items.length).toBe(Number(eligible));
  assertFrozen(fixture, current);
});

it.each(['first', 'second', 'policy', 'standard', 'budget'] as const)('keeps the matching P5 selection, QA facts and ranges after %s changes', async (mode) => {
  let checks = 0;
  const port = qaPort(() => ++checks === 1 && (mode === 'second' || mode === 'budget'));
  const answer = vi.spyOn(port, 'answer');
  const fixture = harness(port);
  const candidates = ['one', 'two'].map((id) => revision(id, { type: 'WorldClaim', statement: `blue policy ${id} 中文🧭` }));
  fixture.setRevisions([...candidates, revision('structured-standard', { type: 'UserDecision' })]);
  fixture.setDecisionSupportEnabled(true);
  fixture.setDecisionStandard(
    structuredStandard('check maintenance history and exit cost', 'production dependency', ['maintenance history', 'exit cost'], true),
  );
  const prepared = await fixture.context.prepare(
    request({ taskText: 'Should I choose a production dependency A or B? Check maintenance history and exit cost.', maxItems: 2, deadlineMs: 1000 }),
  );
  expect(prepared.decisionSupport?.block).not.toBeNull();
  expect(prepared.items.map((item) => item.revisionId)).toEqual(['one']);
  expect(prepared.ordinaryFallback!.items.map((item) => item.revisionId)).toEqual(['one', 'two']);
  const blockText = prepared.renderedContent.slice(prepared.decisionSupport!.blockStart!);
  if (mode === 'policy') fixture.setDecisionSupportEnabled(false);
  if (mode === 'standard') fixture.setHeldStandard(true);
  if (mode === 'budget') fixture.setBudgetAvailable(false);
  const current = commitObserved(fixture, prepared);
  const hasBlock = mode === 'second';
  expect(current.decisionSupport?.reason).toBe(
    { first: 'P5_UNAVAILABLE', second: 'INCLUDED', policy: 'POLICY_CHANGED', standard: 'STANDARD_STALE', budget: 'BUDGET_EXHAUSTED' }[mode],
  );
  expect(current.items.map((item) => item.revisionId)).toEqual(hasBlock ? ['one'] : ['one', 'two']);
  expect(current.selectionFrame!.candidates.filter((entry) => entry.usedForQa).map((entry) => entry.revisionId)).toEqual(['one']);
  expect(current.selectionFrame!.maxItems).toBe(hasBlock ? 1 : 2);
  if (hasBlock) {
    const support = current.decisionSupport!;
    expect(current.renderedContent.slice(support.blockStart!, support.blockStart! + support.blockLength!)).toBe(blockText);
    expect(support.blockStart).toBe(current.renderedContent.length - blockText.length);
    expect(support.blockLength).toBe(blockText.length);
  } else expect(current.decisionSupport).toMatchObject({ block: null, blockStart: null, blockLength: null });
  for (const item of current.items)
    expect(current.renderedContent).toContain(renderContextLine(candidates.find((candidate) => candidate.revisionId === item.revisionId)!));
  expect(Buffer.byteLength(current.renderedContent, 'utf8')).toBeLessThanOrEqual(2200);
  assertFrozen(fixture, current);
  expect(fixture.context.explain({ packId: current.packId })?.decisionSupport?.presentation.packIncluded).toBe(hasBlock);
  expect(answer).toHaveBeenCalledTimes(1);
});

it.each(['grant', 'delete', 'deadline', 'committer'] as const)('does not let a stale answer bypass %s rejection and rollback', async (mode) => {
  const fixture = harness(qaPort(() => false));
  fixture.setRevisions([revision('reject')]);
  const prepared = await fixture.context.prepare(request());
  if (mode === 'grant') fixture.database.run("UPDATE dl_data_use_grants SET state='revoked' WHERE permission_id='context-grant'");
  if (mode === 'delete') fixture.database.run('UPDATE dl_owner_generation_watermarks SET deletion_generation=deletion_generation+1');
  if (mode === 'deadline') fixture.setDeadlineNow(prepared.deadlineMs);
  expect(() =>
    fixture.context.commit(prepared, () => {
      throw new Error('synthetic committer failure');
    }),
  ).toThrow({ grant: ContextCommitRejected, delete: ContextIndexStale, deadline: ContextDeadlineExceeded, committer: 'synthetic committer failure' }[mode]);
  for (const table of [
    'ct_context_packs',
    'ct_context_pack_items',
    'ct_context_selection_frames',
    'ct_context_evidence_answer_claims',
    'ct_p5_decision_frames',
  ]) {
    expect(fixture.database.get(`SELECT count(*) AS n FROM ${table}`)).toEqual({ n: 0 });
  }
});

it('expires legacy renderer replay without rewriting the historical pack', async () => {
  const fixture = harness(qaPort(() => false));
  fixture.setRevisions([revision('legacy')]);
  const prepared = await fixture.context.prepare(request());
  const current = commitObserved(fixture, prepared);
  assertFrozen(fixture, current);
  const db = fixture.database;
  const frame = db.get<{ metadata_json: string }>('SELECT metadata_json FROM ct_context_selection_frames WHERE pack_id=?', current.packId)!;
  db.run(
    'UPDATE ct_context_selection_frames SET metadata_json=? WHERE pack_id=?',
    JSON.stringify({ ...JSON.parse(frame.metadata_json), rendererVersion: 'global-context-v5' }),
    current.packId,
  );
  db.run('UPDATE ct_context_packs SET renderer_version=?, rendered_content=? WHERE pack_id=?', 'global-context-v5', 'historical short body', current.packId);
  const historical = db.get('SELECT * FROM ct_context_packs WHERE pack_id=?', current.packId);
  const changes = db.get('SELECT total_changes() AS n');
  expect(fixture.context.readFrozen({ runId: current.runId, nativeTurnId: current.request.nativeTurnId, packIdentity: current.packIdentity })).toBeNull();
  expect(() => fixture.context.explain({ packId: current.packId })).not.toThrow();
  expect(db.get('SELECT * FROM ct_context_packs WHERE pack_id=?', current.packId)).toEqual(historical);
  expect(db.get('SELECT total_changes() AS n')).toEqual(changes);
});

it('restores whole optional lines and their delivery flags when a protected-only answer becomes stale', async () => {
  const port = qaPort(() => false);
  const answer = port.answer;
  port.answer = async (input) => {
    const value = await answer(input);
    return value.kind === 'ANSWER' ? { ...value, claims: [{ text: 'x'.repeat(900), evidenceSpanIds: ['span-1'] }] } : value;
  };
  const fixture = harness(port);
  const candidates = ['protected', 'optional1', 'optional2'].map((id) =>
    revision(id, { type: id === 'protected' ? 'UserPreference' : 'WorldClaim', statement: 'policy ' + 'x'.repeat(350) }),
  );
  fixture.setRevisions(candidates);
  const prepared = await fixture.context.prepare(request());
  expect(prepared.evidenceAnswer.kind).toBe('ANSWER');
  expect(prepared.truncated).toBe(true);
  expect(prepared.selectionFrame!.candidates.map((entry) => entry.renderedLine)).toEqual([true, false, false]);
  const current = commitObserved(fixture, prepared);
  expect(current.truncated).toBe(false);
  expect(current.items).toHaveLength(3);
  for (const candidate of candidates) expect(current.renderedContent).toContain(renderContextLine(candidate));
  expect(Buffer.byteLength(current.renderedContent, 'utf8')).toBeLessThanOrEqual(2200);
  assertFrozen(fixture, current);
});
