import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type RunningCore } from '../../composition/root.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { insertApplyingOperation, broadApplicability } from '../../test-support/global-cognition-test-support.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { SqliteCognitionRepository } from './cognition-repository.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-evolution-correction-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const core = await startCore({
    dataDir,
    uiDir,
    platform: new FakePlatformAdapter(dataDir),
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(core);
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('Codex test registration missing');
  const run = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'correction-turn',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'correction-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'correction-session',
    nativeTurnId: 'correction-native-turn',
  }).record;
  return { core, run };
}

describe('Cognition correction Evolution boundary', () => {
  it('uses only a committed, opted-in correction as an Evolution signal', async () => {
    const { core, run } = await fixture();
    const userId = core.stack.userControl.getState().userId;
    const basis = core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      commandId: randomUUID(),
      exposureId: null,
      text: 'The earlier interpretation needs correction.',
    });
    const repository = new SqliteCognitionRepository(core.stack.db, new ReadModelStore(core.stack.db));
    repository.insertTrigger({
      triggerId: 'trigger-1',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: basis.sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: 'test',
      priority: 1,
      createdAtMs: 1,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    insertApplyingOperation(repository, 'operation-1');
    repository.insertCognitionWithFirstRevision({
      cognitionId: 'test-cognition',
      revisionId: 'test-revision-1',
      statement: 'Earlier interpretation',
      type: 'UserDirective',
      applicability: broadApplicability,
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'operation-1',
      basisSpanRefs: [{ evidenceSpanId: basis.evidenceSpanId, sourceRevisionId: basis.sourceRevisionId, sourceId: basis.sourceId, ordinal: 0 }],
      createdAtMs: 2,
    });
    const correction = {
      kind: 'CORRECT' as const,
      commandText: 'Use the corrected interpretation.',
      callerIdempotencyKey: 'correction-improvement-test',
      targetHint: { kind: 'COGNITION_ID' as const, cognitionId: 'test-cognition' },
      useForEvolution: true,
    };
    await expect(core.stack.commandRouter.submitBrowserCommand(correction)).rejects.toThrow('Enable improvements');
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_explicit_commands WHERE use_for_evolution = 1')).toEqual({ count: 0 });
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    const bodyRead = vi.spyOn(core.stack.sourceEvidence, 'readEvolutionCorrection');
    const result = await core.stack.commandRouter.submitBrowserCommand(correction);
    expect(result).toMatchObject({ finalResult: 'SAVED', detailCode: 'COGNITION_CORRECTED' });
    expect(bodyRead).not.toHaveBeenCalled();
    const typed = core.stack.db.get<{ source_id: string; source_revision_id: string }>(
      "SELECT source_id, source_revision_id FROM se_user_command_receipts WHERE command_id = ? AND typed_kind = 'COGNITION_CORRECTION_V1'",
      result.commandId,
    );
    expect(typed).toBeDefined();
    expect(core.stack.db.get<{ command_text: string }>('SELECT command_text FROM cg_explicit_commands WHERE command_id = ?', result.commandId)).toEqual({
      command_text: '',
    });
    expect(core.stack.sourceEvidence.readEvolutionCorrection(result.commandId)).toBe(correction.commandText);
    bodyRead.mockClear();
    expect(core.stack.cognition.readEvolutionCorrectionIdentity(result.commandId)).toMatchObject({
      cognitionId: 'test-cognition',
      previousRevisionId: 'test-revision-1',
      successorRevisionId: expect.any(String),
    });
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'SCANNED' });
    expect(bodyRead).not.toHaveBeenCalled();
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_signals')).toEqual({ count: 1 });
    expect(core.stack.db.get<{ kind: string; source_id: string }>('SELECT kind, source_id FROM ev_signals')).toEqual({
      kind: 'COGNITION_CORRECTION',
      source_id: typed!.source_id,
    });
    expect(JSON.stringify(core.stack.db.all('SELECT * FROM ev_signals'))).not.toContain(correction.commandText);
    const correctionGrant = core.stack.dataLifecycle
      .listCurrentGrantedGrants('EVOLUTION_ANALYSIS', userId)
      .find((grant) => grant.scope.source.mode === 'EXACT' && grant.scope.source.value === typed!.source_id);
    expect(correctionGrant).toBeDefined();
    core.stack.dataLifecycle.revokeGrant(correctionGrant!.permissionId);
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'PERMISSION_REQUIRED', inserted: 0 });
    expect(core.stack.evolution.summary().signalCount).toBe(0);
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 1, mode: 'ARRANGE_ONLY' as const, remoteAttemptBudget: 0 });
    expect(await core.stack.commandRouter.submitBrowserCommand(correction)).toMatchObject({ commandId: result.commandId, finalResult: 'SAVED' });
    await expect(core.stack.commandRouter.submitBrowserCommand({ ...correction, commandText: 'A different correction with the same key.' })).rejects.toThrow(
      'command idempotency key',
    );
    expect(bodyRead).not.toHaveBeenCalled();
    const ordinary = await core.stack.commandRouter.submitBrowserCommand({
      ...correction,
      commandText: 'Another ordinary correction.',
      callerIdempotencyKey: 'ordinary-correction-test',
      useForEvolution: false,
    });
    expect(ordinary).toMatchObject({ finalResult: 'SAVED', detailCode: 'COGNITION_CORRECTED' });
    expect(core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'COGNITION_CORRECTION_V1'")).toEqual(
      { count: 1 },
    );
  });

  it('does not propose from corrections whose original interpretation has no frozen model input', async () => {
    const { core, run } = await fixture();
    const userId = core.stack.userControl.getState().userId;
    const basis = core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      commandId: randomUUID(),
      exposureId: null,
      text: 'Three interpretations need recurring correction.',
    });
    const repository = new SqliteCognitionRepository(core.stack.db, new ReadModelStore(core.stack.db));
    repository.insertTrigger({
      triggerId: 'trigger-1',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: basis.sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: 'test',
      priority: 1,
      createdAtMs: 1,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    insertApplyingOperation(repository, 'operation-1');
    for (let group = 0; group < 3; group += 1) {
      repository.insertCognitionWithFirstRevision({
        cognitionId: `guidance-cognition-${group}`,
        revisionId: `guidance-revision-${group}`,
        statement: `Original interpretation ${group}`,
        type: 'UserDirective',
        applicability: broadApplicability,
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0.1,
        assertion: 'AUTO_DERIVED',
        createdByOperationId: 'operation-1',
        basisSpanRefs: [{ evidenceSpanId: basis.evidenceSpanId, sourceRevisionId: basis.sourceRevisionId, sourceId: basis.sourceId, ordinal: 0 }],
        createdAtMs: 2,
      });
    }
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    for (let group = 0; group < 3; group += 1) {
      for (let index = 0; index < 4; index += 1) {
        expect(
          await core.stack.commandRouter.submitBrowserCommand({
            kind: 'CORRECT',
            commandText: `Use corrected interpretation ${group}, revision ${index}.`,
            callerIdempotencyKey: `guidance-correction-${group}-${index}`,
            targetHint: { kind: 'COGNITION_ID', cognitionId: `guidance-cognition-${group}` },
            useForEvolution: true,
          }),
        ).toMatchObject({ finalResult: 'SAVED', detailCode: 'COGNITION_CORRECTED' });
      }
    }
    const bodyRead = vi.spyOn(core.stack.sourceEvidence, 'readEvolutionCorrection');
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'SCANNED', inserted: 12 });
    expect(bodyRead).not.toHaveBeenCalled();
    expect(core.stack.db.get("SELECT COUNT(*) AS count FROM ev_evaluations WHERE target = 'COGNITION_GUIDANCE_V1'")).toEqual({ count: 0 });
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'SCANNED', inserted: 0 });
    expect(core.stack.db.get("SELECT COUNT(*) AS count FROM ev_evaluations WHERE target = 'COGNITION_GUIDANCE_V1'")).toEqual({ count: 0 });
  });
});
