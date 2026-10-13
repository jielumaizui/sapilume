import { expect, it, vi } from 'vitest';
import { capabilityProtocolFixture } from '../../test-support/capability-protocol-fixture.js';
import { CapabilityEvaluation } from './capability-evaluation.js';
import { type CapabilityProtocol, capabilityProtocolForCandidate } from './capability-evaluation-protocol.js';
import type { CapabilityRevision } from './capability-revision.js';

it('freezes feasible deterministic defaults, reachable model budget and inherited comparison envelope before generation', () => {
  const { protocol: fixture } = capabilityProtocolFixture();
  let frozen: CapabilityProtocol;
  const repository = {
    capabilityGapForGoal: () => null,
    saveCapabilityGap: vi.fn(),
    capabilityIdentityForClass: () => null,
    capabilitySchemaVersion: () => 60,
    capabilityCaseGroupSeen: () => false,
    freezeCapabilityProtocol: ({ protocol }: { protocol: CapabilityProtocol }) => {
      frozen = protocol;
    },
    comparisonInitialLibrary: () => [],
    markComparisonGap: vi.fn(),
    learningMethodProtocol: () => ({ effectEnvelope: 'DETERMINISTIC_ONLY' }),
  } as unknown as ConstructorParameters<typeof CapabilityEvaluation>[0]['repository'];
  const evaluator = new CapabilityEvaluation({
    repository,
    dailyModelCalls: () => 8,
    modelTokenLimit: () => 100,
    runtimeDigest: 'a'.repeat(64),
    initialLibrary: () => [],
  });
  const input = {
    programmeId: 'programme',
    userId: 'user',
    problemId: fixture.gapId,
    goalRef: { sourceId: fixture.gapId, sourceRevisionId: fixture.capabilityId, evidenceSpanId: fixture.evaluationId },
    model: fixture.model,
  };
  evaluator.prepare({ ...input, evaluationWindowDays: 30 });
  expect(frozen!).toMatchObject({
    effectEnvelope: 'DETERMINISTIC_ONLY',
    repeats: { C: 1, ABLATION: 1 },
    budget: { maxModelCalls: 181, minimumDays: 23, evidenceAvailability: 'AVAILABLE' },
  });
  evaluator.prepare({ ...input, evaluationWindowDays: 90 });
  expect(frozen!).toMatchObject({
    effectEnvelope: 'BOUNDED_MODEL',
    repeats: { C: 3, ABLATION: 3 },
    budget: { maxModelCalls: 649, minimumDays: 82, evidenceAvailability: 'AVAILABLE' },
  });
  evaluator.prepare({
    ...input,
    evaluationWindowDays: 90,
    comparison: {
      outerEvaluationId: fixture.evaluationId,
      phase: 'VERIFICATION',
      ordinal: 0,
      family: 'TIME_ALIGNMENT',
      goal: 'Compare windows',
      generatorSeed: 1,
      validUntilMs: Date.now() + 90 * 86400000,
    },
  });
  expect(frozen!).toMatchObject({ effectEnvelope: 'DETERMINISTIC_ONLY', budget: { maxModelCalls: 181 } });
});
it('refuses stochastic candidates under a previously frozen deterministic budget', () => {
  const { protocol } = capabilityProtocolFixture();
  const revision = { revisionId: 'candidate', role: 'TASK_METHOD', specification: { workflow: [{ kind: 'infer' }] } } as unknown as CapabilityRevision;
  expect(() => capabilityProtocolForCandidate({ ...protocol, effectEnvelope: 'DETERMINISTIC_ONLY' }, revision, () => null)).toThrow(
    'CAPABILITY_EFFECT_ENVELOPE_EXCEEDED',
  );
});
