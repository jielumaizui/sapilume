import { rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityHttpFixture } from '../../test-support/capability-http-fixture.js';
import { freePort, loopbackHttp } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { ContextPackExplanationResponseSchema } from './contracts/context.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { requestSourceBoundContext } from '../../test-support/source-bound-context-fixture.js';
import type { ProblemSourceRef } from '../../modules/cognition/problem-thread.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function nonemptyWorkshop(twoCandidates = false) {
  const firstStatement = 'Synthetic deployment policy uses a fixed rollback window.';
  let statement = firstStatement;
  const secondStatement = 'Deployment responders designate an incident commander.';
  const fixture = await startCapabilityHttpFixture(roots, cores, undefined, undefined, undefined, (request) => ({
    interpretations: [
      {
        statement,
        type: 'WorldClaim',
        targetSpanIds: request.spans.map((span) => span.spanId),
        sourceRevisionIds: [...new Set(request.spans.map((span) => span.sourceRevisionId))],
        applicability: { summary: 'deployment policy', activities: ['deployment'], objects: [], toolsTechnologies: [], environments: [], audiences: [] },
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        assertionStatus: 'AUTO_DERIVED',
        confidence: 0.9,
        rationaleSummary: 'The synthetic primary input states the policy.',
        relations: [],
      },
    ],
  }));
  const { core, active } = fixture;
  const userId = core.stack.userControl.getState().userId;
  core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: active.profileId,
      profileGeneration: active.generation,
      modelRole: 'LLM',
      modelPurpose: 'COGNITION_INTERPRETATION',
      destinationFingerprint: active.destinationFingerprint,
    }),
  });
  // Each REMEMBER admits one winner; two real commands supply two current revisions.
  for (const text of twoCandidates ? [firstStatement, secondStatement] : [firstStatement]) {
    statement = text;
    const id = randomUUID();
    const source = core.stack.sourceEvidence.runFeedback.record({
      sourceId: core.stack.sourceEvidence.runFeedback.allocateSourceId(),
      userId,
      commandId: id,
      judgmentStandardCommandId: id,
      text,
      permissionGeneration: 1,
      fingerprint: `ct01-${id}`,
    }).record;
    const callerIdempotencyKey = randomUUID();
    await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: 'Remember the synthetic deployment policy.',
      callerIdempotencyKey,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    await fixture.run();
    const receipt = core.stack.commandRouter.browserCommandReceipt(callerIdempotencyKey);
    expect(receipt, JSON.stringify({ syntheticInput: text, receipt })).toMatchObject({ finalResult: 'SAVED' });
    await vi.waitUntil(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        return core.stack.cognitionLexicalIndex.projectionStatus().isCurrent;
      },
      { timeout: 2000, interval: 1 },
    );
  }
  const refs = core.stack.db.all<ProblemSourceRef>(
    `SELECT DISTINCT revision.source_id AS sourceId, revision.source_revision_id AS sourceRevisionId, span.evidence_span_id AS evidenceSpanId
     FROM cg_cognitions AS cognition
     JOIN cg_revision_evidence AS basis ON basis.cognitive_revision_id = cognition.current_revision_id
     JOIN se_evidence_spans AS span ON span.evidence_span_id = basis.evidence_span_id
     JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
     JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id`,
  );
  expect(refs.length).toBeGreaterThan(0);
  const problem = core.stack.capabilityCommands.createProblem('WORKSHOP', {
    requestId: randomUUID(),
    question: 'Which rollback window does the synthetic deployment policy use?',
    sourceRefs: refs,
  });
  const task = core.stack.capabilityCommands.acceptTask('WORKSHOP', {
    requestId: randomUUID(),
    problemId: problem.problemId,
    method: 'AUTO',
    inputRefs: refs,
  });
  await fixture.run();
  expect(core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)?.state).toBe('SUCCEEDED');
  const pack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE execution_id = ?', task.executionId)!;
  expect(core.stack.db.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_pack_items WHERE pack_id = ?', pack.pack_id)!.count).toBeGreaterThan(0);
  return { ...fixture, packId: pack.pack_id, task, problem, userId };
}

async function sourceBoundAgent(fixture: Awaited<ReturnType<typeof startCapabilityHttpFixture>>, expectedOutcome: 'EMPTY' | 'PREPARED' = 'PREPARED') {
  const { core } = fixture;
  const userId = core.stack.userControl.getState().userId;
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE)!;
  const grant = core.stack.dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  const nativeTurnId = randomUUID();
  const result = await requestSourceBoundContext(
    core,
    {
      conversationCaptureGeneration: 0,
      turnId: nativeTurnId,
      nativeTurnId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'ct01-isolated-codex',
      agentSessionGeneration: 1,
      nativeSessionId: randomUUID(),
      userId,
      contextPermissionGeneration: grant.generation,
      deletionGenerationObserved: 0,
      taskText: 'Which rollback window does the synthetic deployment policy use?',
      currentCwd: null,
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  expect(result).not.toHaveProperty('transient');
  if ('transient' in result) throw new Error('Source-bound Agent Context was not prepared');
  expect(result.delivery.outcome).toBe(expectedOutcome);
  const agent = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', result.record.runId)!;
  return agent.pack_id;
}

async function checkAgentFrames(core: RunningCore, packId: string, headers: Record<string, string>) {
  const db = core.stack.db;
  const frame = db.get<{ consumer_kind: string; metadata_json: string; query_binding_json: string; expires_at_ms: number }>(
    'SELECT consumer_kind,metadata_json,query_binding_json,expires_at_ms FROM ct_context_selection_frames WHERE pack_id = ?',
    packId,
  )!;
  const metadata = JSON.parse(frame.metadata_json) as { candidates: { revisionId: string; selected: boolean }[] };
  const explanation = core.stack.context.explain({ packId })!;
  const expectCorrupt = async () => {
    expect(() => core.stack.context.explain({ packId })).toThrowError(expect.objectContaining({ code: 'CONTEXT_STATE_CORRUPT' }));
    const response = await loopbackHttp({ port: core.port, path: `/api/v1/context-packs/${packId}/explanation`, headers });
    expect(response.status, response.body).toBe(500);
    expect(JSON.parse(response.body)).toMatchObject({ code: 'CONTEXT_STATE_CORRUPT' });
  };
  try {
    for (const damaged of [
      '{}',
      JSON.stringify({ candidates: [{ revisionId: 'unknown', selected: false, renderedLine: 'false', usedForQa: false }] }),
      JSON.stringify({
        candidates: explanation.decisions.some((entry) => entry.item !== null)
          ? metadata.candidates.map((candidate) => ({ ...candidate, selected: false }))
          : [{ revisionId: 'unknown', selected: true, renderedLine: false, usedForQa: false }],
      }),
    ]) {
      db.run('UPDATE ct_context_selection_frames SET metadata_json = ? WHERE pack_id = ?', damaged, packId);
      await expectCorrupt();
    }
    try {
      db.exec('PRAGMA ignore_check_constraints = ON');
      db.run('UPDATE ct_context_selection_frames SET metadata_json = ? WHERE pack_id = ?', '{broken', packId);
    } finally {
      db.exec('PRAGMA ignore_check_constraints = OFF');
    }
    await expectCorrupt();
    db.run('UPDATE ct_context_selection_frames SET metadata_json = ? WHERE pack_id = ?', frame.metadata_json, packId);
    try {
      db.exec('PRAGMA ignore_check_constraints = ON');
      db.run("UPDATE ct_context_selection_frames SET consumer_kind = 'WORKSHOP_ANALYSIS' WHERE pack_id = ?", packId);
    } finally {
      db.exec('PRAGMA ignore_check_constraints = OFF');
    }
    await expectCorrupt();
    db.run('UPDATE ct_context_selection_frames SET consumer_kind = ? WHERE pack_id = ?', frame.consumer_kind, packId);
    const turn = db.get<{ native_turn_id: string }>('SELECT native_turn_id FROM ct_context_packs WHERE pack_id = ?', packId)!;
    try {
      db.run('UPDATE ct_context_packs SET native_turn_id = ? WHERE pack_id = ?', Buffer.from(turn.native_turn_id), packId);
      await expectCorrupt();
    } finally {
      db.run('UPDATE ct_context_packs SET native_turn_id = ? WHERE pack_id = ?', turn.native_turn_id, packId);
    }
    db.run('UPDATE ct_context_selection_frames SET expires_at_ms = ? WHERE pack_id = ?', Date.now() - 1, packId);
    const withoutFrame = explanation.decisions.map((decision) => ({ ...decision, delivery: null }));
    expect(core.stack.context.explain({ packId })?.decisions).toEqual(withoutFrame);
    db.run('DELETE FROM ct_context_selection_frames WHERE pack_id = ?', packId);
    expect(core.stack.context.explain({ packId })?.decisions).toEqual(withoutFrame);
  } finally {
    db.run(
      'INSERT OR REPLACE INTO ct_context_selection_frames (pack_id,consumer_kind,metadata_json,query_binding_json,expires_at_ms) VALUES (?,?,?,?,?)',
      packId,
      frame.consumer_kind,
      frame.metadata_json,
      frame.query_binding_json,
      frame.expires_at_ms,
    );
  }
}

it('preserves distinct delivery facts for actual nonempty Workshop and source-bound Agent packs', async () => {
  const fixture = await nonemptyWorkshop();
  const { core, readHeaders, packId } = fixture;
  const workshop = await loopbackHttp({ port: core.port, path: `/api/v1/context-packs/${packId}/explanation`, headers: readHeaders });
  expect(workshop.status, workshop.body).toBe(200);
  const view = ContextPackExplanationResponseSchema.parse(JSON.parse(workshop.body));
  expect(view.decisions.some((decision) => decision.item !== null)).toBe(true);
  expect(view.decisions.every((decision) => decision.delivery === null)).toBe(true);
  const agent = { pack_id: await sourceBoundAgent(fixture) };
  const response = await loopbackHttp({ port: core.port, path: `/api/v1/context-packs/${agent.pack_id}/explanation`, headers: readHeaders });
  expect(response.status, response.body).toBe(200);
  const agentView = ContextPackExplanationResponseSchema.parse(JSON.parse(response.body));
  expect(agentView.consumerKind).toBe('AGENT_RUN');
  expect(agentView.decisions.some((decision) => decision.item !== null && decision.delivery?.renderedLine === true)).toBe(true);
  const frozen = JSON.parse(
    core.stack.db.get<{ metadata_json: string }>('SELECT metadata_json FROM ct_context_selection_frames WHERE pack_id = ?', agent.pack_id)!.metadata_json,
  ) as { candidates: { revisionId: string; selected: boolean; renderedLine: boolean; usedForQa: boolean }[] };
  for (const decision of agentView.decisions.filter((entry) => entry.item !== null)) {
    const selected = frozen.candidates.find((entry) => entry.revisionId === decision.cognitiveRevisionId && entry.selected)!;
    expect(selected).toBeDefined();
    expect(decision.delivery).toEqual({ renderedLine: selected.renderedLine, usedForQa: selected.usedForQa });
  }
  await checkAgentFrames(core, agent.pack_id, readHeaders);
}, 15_000);

it('explains the actual successful Workshop Action through the authenticated existing HTTP contract', async () => {
  const fixture = await startCapabilityHttpFixture(roots, cores);
  const problem = await fixture.create();
  const task = await fixture.accept(problem.problemId);
  await fixture.run();
  const { core, readHeaders } = fixture;
  expect(core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)?.state).toBe('SUCCEEDED');
  const pack = core.stack.db.get<{ pack_id: string; pack_identity: string; command_id: string }>(
    "SELECT pack_id,pack_identity,command_id FROM ct_context_packs WHERE consumer_kind = 'WORKSHOP_ANALYSIS' AND execution_id = ?",
    task.executionId,
  )!;
  expect(pack).toBeDefined();
  const frame = core.stack.db.get<{ metadata_json: string; query_binding_json: string }>(
    'SELECT metadata_json,query_binding_json FROM ct_context_selection_frames WHERE pack_id = ?',
    pack.pack_id,
  )!;
  expect(JSON.parse(frame.metadata_json)).not.toHaveProperty('candidates');
  const path = `/api/v1/context-packs/${encodeURIComponent(pack.pack_id)}/explanation`;
  const missing = await loopbackHttp({ port: core.port, path: '/api/v1/context-packs/unknown-pack/explanation', headers: readHeaders });
  expect(missing.status, missing.body).toBe(404);
  expect(missing.body).toContain('CONTEXT_EXPLANATION_NOT_FOUND');
  const unauthenticated = await loopbackHttp({
    port: core.port,
    path,
    headers: { host: readHeaders.host, origin: readHeaders.origin },
  });
  expect(unauthenticated.status).toBe(401);
  const response = await loopbackHttp({ port: core.port, path, headers: readHeaders });
  expect(response.status, response.body).toBe(200);
  const explanation = ContextPackExplanationResponseSchema.parse(JSON.parse(response.body));
  expect(explanation).toMatchObject({
    packId: pack.pack_id,
    packIdentity: pack.pack_identity,
    consumerKind: 'WORKSHOP_ANALYSIS',
    commandId: pack.command_id,
    problemId: problem.problemId,
    executionId: task.executionId,
    runId: null,
    nativeTurnId: null,
    status: 'FROZEN',
  });
  expect(core.stack.context.explain({ packId: pack.pack_id })).toMatchObject({ consumerKind: 'WORKSHOP_ANALYSIS', executionId: task.executionId });
  expect(explanation.decisions.every((decision) => decision.delivery === null)).toBe(true);
  const agentPackId = await sourceBoundAgent(fixture, 'EMPTY');
  const emptyAgent = core.stack.context.explain({ packId: agentPackId });
  expect(emptyAgent?.consumerKind).toBe('AGENT_RUN');
  expect(emptyAgent?.decisions.filter((decision) => decision.item !== null)).toEqual([]);
  await checkAgentFrames(core, agentPackId, readHeaders);
  expect(core.stack.db.get('SELECT metadata_json,query_binding_json FROM ct_context_selection_frames WHERE pack_id = ?', pack.pack_id)).toEqual(frame);
});

it.each([false, true])(
  'rejects damaged Workshop frames and preserves historical reads (nonempty=%s)',
  async (nonempty) => {
    const fixture = nonempty ? await nonemptyWorkshop(true) : await startCapabilityHttpFixture(roots, cores);
    const { core, readHeaders } = fixture;
    let packId: string;
    if ('packId' in fixture && typeof fixture.packId === 'string') packId = fixture.packId;
    else {
      const problem = await fixture.create();
      const task = await fixture.accept(problem.problemId);
      await fixture.run();
      packId = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE execution_id = ?', task.executionId)!.pack_id;
    }
    const db = core.stack.db;
    const frame = db.get<{ consumer_kind: string; metadata_json: string; query_binding_json: string; expires_at_ms: number }>(
      'SELECT consumer_kind,metadata_json,query_binding_json,expires_at_ms FROM ct_context_selection_frames WHERE pack_id = ?',
      packId,
    )!;
    const metadata = JSON.parse(frame.metadata_json) as Record<string, unknown>;
    const binding = JSON.parse(frame.query_binding_json) as Record<string, unknown>;
    const packBefore = db.get('SELECT * FROM ct_context_packs WHERE pack_id = ?', packId);
    const framePatch = (value: { metadata?: string; binding?: string; consumer?: string }) => {
      db.run(
        'UPDATE ct_context_selection_frames SET consumer_kind=?,metadata_json=?,query_binding_json=? WHERE pack_id=?',
        value.consumer ?? frame.consumer_kind,
        value.metadata ?? frame.metadata_json,
        value.binding ?? frame.query_binding_json,
        packId,
      );
    };
    const cases = [
      { name: 'metadata invalid JSON', metadata: '{broken', sqlRejects: true },
      { name: 'metadata missing fields', metadata: '{}' },
      ...[
        ['maxItems', 0],
        ['maxItems', 21],
        ['outputBudgetChars', 255],
        ['outputBudgetChars', 2201],
        ['evaluatedAtMs', Number(metadata.evaluatedAtMs) + 1],
        ['cognitionWatermark', `${metadata.cognitionWatermark}0`],
        ['contextWatermark', Number(metadata.contextWatermark) + 1],
        ['rendererVersion', 'wrong-renderer'],
      ].map(([key, value]) => ({ name: `metadata ${key} ${value}`, metadata: JSON.stringify({ ...metadata, [String(key)]: value }) })),
      { name: 'binding invalid JSON', binding: '{broken', sqlRejects: true },
      { name: 'binding wrong kind', binding: JSON.stringify({ ...binding, kind: 'EXACT_SOURCE' }), sqlRejects: true },
      ...[
        ['commandId', 'wrong-command'],
        ['problemId', 'wrong-problem'],
        ['executionId', 'wrong-execution'],
        ['sourceRevisionId', ''],
        ['evidenceSpanId', ''],
        ['inputCutDigest', 'f'.repeat(63)],
        ['queryTruncated', 'false'],
        ['termsVersion', ''],
      ].map(([key, value]) => ({ name: `binding ${key}`, binding: JSON.stringify({ ...binding, [String(key)]: value }) })),
      { name: 'unknown frame consumer', consumer: 'UNKNOWN', sqlRejects: true },
      {
        name: 'frame and pack consumer mismatch',
        consumer: 'AGENT_RUN',
        binding: JSON.stringify({ kind: 'UNAVAILABLE', reason: 'SOURCE_NOT_READY' }),
      },
    ];
    for (const damaged of cases) {
      if ('sqlRejects' in damaged) expect(() => framePatch(damaged), damaged.name).toThrow();
      try {
        db.exec('PRAGMA ignore_check_constraints = ON');
        framePatch(damaged);
      } finally {
        db.exec('PRAGMA ignore_check_constraints = OFF');
      }
      try {
        expect(() => core.stack.context.explain({ packId }), damaged.name).toThrowError(expect.objectContaining({ code: 'CONTEXT_STATE_CORRUPT' }));
        const response = await loopbackHttp({ port: core.port, path: `/api/v1/context-packs/${packId}/explanation`, headers: readHeaders });
        expect(response.status, `${damaged.name}: ${response.body}`).toBe(500);
        expect(JSON.parse(response.body)).toMatchObject({ code: 'CONTEXT_STATE_CORRUPT' });
        expect(db.get('SELECT * FROM ct_context_packs WHERE pack_id = ?', packId)).toEqual(packBefore);
      } finally {
        framePatch({});
      }
    }
    for (const [column, value] of [
      ['consumer_kind', 'UNKNOWN'],
      ['native_turn_id', 'not-a-workshop-turn'],
    ] as const) {
      try {
        db.exec('PRAGMA ignore_check_constraints = ON');
        db.run(`UPDATE ct_context_packs SET ${column} = ? WHERE pack_id = ?`, value, packId);
      } finally {
        db.exec('PRAGMA ignore_check_constraints = OFF');
      }
      try {
        expect(() => core.stack.context.explain({ packId })).toThrowError(expect.objectContaining({ code: 'CONTEXT_STATE_CORRUPT' }));
      } finally {
        db.run(`UPDATE ct_context_packs SET ${column} = ? WHERE pack_id = ?`, column === 'consumer_kind' ? 'WORKSHOP_ANALYSIS' : null, packId);
      }
    }
    if (nonempty) {
      expect(core.stack.context.explain({ packId })?.decisions.filter((entry) => entry.item !== null)).toHaveLength(2);
      framePatch({ metadata: JSON.stringify({ ...metadata, maxItems: 1.5 }) });
      expect(() => core.stack.context.explain({ packId })).not.toThrow();
      framePatch({ metadata: JSON.stringify({ ...metadata, maxItems: 1 }) });
      expect(() => core.stack.context.explain({ packId })).toThrowError(expect.objectContaining({ code: 'CONTEXT_STATE_CORRUPT' }));
      framePatch({});
    }
    const body = db.get<{ rendered_content: string }>('SELECT rendered_content FROM ct_context_packs WHERE pack_id = ?', packId)!.rendered_content;
    try {
      framePatch({ metadata: JSON.stringify({ ...metadata, outputBudgetChars: 256 }) });
      for (const exact of ['a'.repeat(256), `${'界'.repeat(85)}a`]) {
        expect(Buffer.byteLength(exact, 'utf8')).toBe(256);
        db.run('UPDATE ct_context_packs SET rendered_content = ? WHERE pack_id = ?', exact, packId);
        expect(() => core.stack.context.explain({ packId })).not.toThrow();
      }
      db.run('UPDATE ct_context_packs SET rendered_content = ? WHERE pack_id = ?', '界'.repeat(86), packId);
      expect(() => core.stack.context.explain({ packId })).toThrowError(expect.objectContaining({ code: 'CONTEXT_STATE_CORRUPT' }));
    } finally {
      db.run('UPDATE ct_context_packs SET rendered_content = ? WHERE pack_id = ?', body, packId);
      framePatch({});
    }
    const olderMetadata = { ...metadata, rendererVersion: 'historical-workshop-renderer' };
    framePatch({ metadata: JSON.stringify(olderMetadata), binding: JSON.stringify({ ...binding, termsVersion: 'historical-query-terms' }) });
    db.run('UPDATE ct_context_packs SET renderer_version = ? WHERE pack_id = ?', olderMetadata.rendererVersion, packId);
    try {
      const historicalFrame = db.get('SELECT * FROM ct_context_selection_frames WHERE pack_id = ?', packId);
      const beforeReads = db.get('SELECT total_changes() AS count');
      expect(() => core.stack.context.explain({ packId })).not.toThrow();
      const explanation = core.stack.context.explain({ packId });
      expect(explanation?.decisions.some((entry) => entry.item !== null)).toBe(nonempty);
      expect(explanation?.decisions.every((entry) => entry.delivery === null)).toBe(true);
      expect(core.stack.context.explain({ packId, cognitionId: 'not-in-the-frozen-pack' })?.status).toBe('HISTORICAL_DECISION_UNAVAILABLE');
      expect(db.get('SELECT total_changes() AS count')).toEqual(beforeReads);
      expect(db.get('SELECT * FROM ct_context_selection_frames WHERE pack_id = ?', packId)).toEqual(historicalFrame);
      db.run('UPDATE ct_context_selection_frames SET expires_at_ms = ? WHERE pack_id = ?', Date.now() - 1, packId);
      expect(core.stack.context.explain({ packId })?.decisions).toEqual(explanation?.decisions);
      db.run('DELETE FROM ct_context_selection_frames WHERE pack_id = ?', packId);
      expect(core.stack.context.explain({ packId })?.decisions).toEqual(explanation?.decisions);
    } finally {
      db.run('UPDATE ct_context_packs SET renderer_version = ? WHERE pack_id = ?', String(metadata.rendererVersion), packId);
      db.run(
        'INSERT OR REPLACE INTO ct_context_selection_frames (pack_id,consumer_kind,metadata_json,query_binding_json,expires_at_ms) VALUES (?,?,?,?,?)',
        packId,
        frame.consumer_kind,
        frame.metadata_json,
        frame.query_binding_json,
        frame.expires_at_ms,
      );
    }
    db.run('UPDATE ct_context_packs SET expires_at_ms = ? WHERE pack_id = ?', Date.now() - 1, packId);
    expect(core.stack.context.explain({ packId })).toBeNull();
    const expired = await loopbackHttp({ port: core.port, path: `/api/v1/context-packs/${packId}/explanation`, headers: readHeaders });
    expect(expired.status).toBe(404);
    db.run('UPDATE ct_context_packs SET expires_at_ms = ?, invalidated_at_ms = ? WHERE pack_id = ?', Date.now() + 60_000, Date.now(), packId);
    expect(core.stack.context.explain({ packId })).toBeNull();
    const invalidated = await loopbackHttp({ port: core.port, path: `/api/v1/context-packs/${packId}/explanation`, headers: readHeaders });
    expect(invalidated.status).toBe(404);
  },
  15_000,
);

it('reopens real Workshop and Agent packs without rewriting their frozen explanation data', async () => {
  const fixture = await nonemptyWorkshop();
  const agentPackId = await sourceBoundAgent(fixture);
  const packIds = [fixture.packId, agentPackId];
  const before = packIds.map((packId) => ({
    explanation: fixture.core.stack.context.explain({ packId }),
    pack: fixture.core.stack.db.get('SELECT * FROM ct_context_packs WHERE pack_id = ?', packId),
    frame: fixture.core.stack.db.get('SELECT * FROM ct_context_selection_frames WHERE pack_id = ?', packId),
  }));
  await fixture.core.close();
  cores.splice(cores.indexOf(fixture.core), 1);
  const { startCore } = await import('../../../dist/composition/root.js');
  const reopened = (await startCore({
    dataDir: fixture.platform.defaultDataDir(),
    uiDir: join(dirname(fixture.platform.defaultDataDir()), 'ui'),
    platform: fixture.platform,
    modelTransport: fixture.transport,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  })) as unknown as RunningCore;
  cores.push(reopened);
  await reopened.stack.stopBackgroundWork();
  for (const [index, packId] of packIds.entries()) {
    const changes = reopened.stack.db.get('SELECT total_changes() AS count');
    expect(reopened.stack.context.explain({ packId })).toEqual(before[index]!.explanation);
    expect(reopened.stack.db.get('SELECT total_changes() AS count')).toEqual(changes);
    expect(reopened.stack.db.get('SELECT * FROM ct_context_packs WHERE pack_id = ?', packId)).toEqual(before[index]!.pack);
    expect(reopened.stack.db.get('SELECT * FROM ct_context_selection_frames WHERE pack_id = ?', packId)).toEqual(before[index]!.frame);
  }
}, 15_000);
