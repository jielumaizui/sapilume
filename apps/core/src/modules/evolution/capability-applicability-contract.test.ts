import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson } from '../../support/canonical-json.js';
import { syntheticCapabilityGuardSource } from '../../test-support/capability-applicability-fixture.js';
import { capabilitySpecificationBusinessProjection } from '../../test-support/capability-capacity-fixture.js';
import { syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { syntheticLearningMethod, syntheticLearningMethodBuild } from '../../test-support/learning-method-fixture.js';
import { CapabilityBuildWireSchema, parseCapabilityBuildResult } from './capability-build-model.js';
import {
  CapabilityRevisionSchema,
  capabilityDigest,
  capabilityRevisionWithinLimits,
  type GeneratedCapabilitySpec,
  GeneratedCapabilitySpecSchema,
  GeneratedLearningMethodSpecSchema,
  HistoricalCapabilityRevisionSchema,
  sealCapabilityGuard,
} from './capability-revision.js';
import { LearningMethodBuildWireSchema, parseLearningMethodBuildResult } from './learning-method-model.js';

function specification(): GeneratedCapabilitySpec {
  const result = parseCapabilityBuildResult(syntheticCapabilityBuild());
  if (result.kind !== 'BUILT') throw new Error('Expected synthetic builder output');
  return result.specification;
}

function revision(spec = specification()) {
  return CapabilityRevisionSchema.parse({
    capabilityId: randomUUID(),
    revisionId: randomUUID(),
    parentRevisionId: null,
    role: 'TASK_METHOD',
    specification: spec,
    programDigests: Object.fromEntries(spec.programs.map(({ programId, sourceUtf8 }) => [programId, createHash('sha256').update(sourceUtf8).digest('hex')])),
    producerCutRef: 'a'.repeat(64),
    learningAttemptId: randomUUID(),
    lineageRefs: ['synthetic-source-revision'],
    runtimeContract: 'JSON_PURE_V1',
    digestContract: 'CANONICAL_JSON_V1',
    createdAtMs: 1,
  });
}

it('requires an explicit guard in both current builder wires and seals exact source bytes in Core', () => {
  const wire = syntheticCapabilityBuild();
  const spec = specification();
  expect(spec.applicability.guard.digest).toBe(createHash('sha256').update(wire.specification.applicability.guard.sourceUtf8).digest('hex'));
  const { guard: _guard, ...description } = wire.specification.applicability;
  expect(CapabilityBuildWireSchema.safeParse({ ...wire, specification: { ...wire.specification, applicability: description } }).success).toBe(false);
  expect(CapabilityBuildWireSchema.safeParse({ ...wire, specification: { ...wire.specification, applicability: spec.applicability } }).success).toBe(false);
  const learner = syntheticLearningMethodBuild();
  const result = parseLearningMethodBuildResult(learner);
  expect(result.kind).toBe('BUILT');
  expect(LearningMethodBuildWireSchema.safeParse({ ...learner, specification: { ...learner.specification, applicability: description } }).success).toBe(false);
  const learning = syntheticLearningMethod();
  expect(GeneratedLearningMethodSpecSchema.safeParse(learning).success).toBe(true);
  expect(GeneratedLearningMethodSpecSchema.safeParse({ ...learning, applicability: description }).success).toBe(false);
});

it('binds guard bytes independently of business programme digests and rejects an id collision', () => {
  const current = revision();
  const guard = current.specification.applicability.guard;
  const altered = {
    ...current,
    specification: {
      ...current.specification,
      applicability: { ...current.specification.applicability, guard: { ...guard, sourceUtf8: `${guard.sourceUtf8}\n` } },
    },
  };
  expect(CapabilityRevisionSchema.safeParse(altered).success).toBe(false);
  const changed = CapabilityRevisionSchema.parse({
    ...altered,
    specification: {
      ...altered.specification,
      applicability: {
        ...altered.specification.applicability,
        guard: sealCapabilityGuard(syntheticCapabilityGuardSource(altered.specification.applicability.guard.sourceUtf8)),
      },
    },
  });
  expect(capabilityDigest(changed)).not.toBe(capabilityDigest(current));
  expect(changed.programDigests).toEqual(current.programDigests);
  expect(
    GeneratedCapabilitySpecSchema.safeParse({
      ...current.specification,
      applicability: { ...current.specification.applicability, guard: { ...guard, programId: current.specification.programs[0]!.programId } },
    }).success,
  ).toBe(false);
});

it('reads a guard-free immutable historical manifest without admitting or rewriting it', () => {
  const current = revision();
  const historical = { ...current, specification: capabilitySpecificationBusinessProjection(current.specification) };
  const before = canonicalJson(historical);
  const decoded = HistoricalCapabilityRevisionSchema.parse(historical);
  expect(canonicalJson(decoded)).toBe(before);
  expect(capabilityDigest(decoded)).toBe(createHash('sha256').update(before).digest('hex'));
  expect(CapabilityRevisionSchema.safeParse(decoded).success).toBe(false);
  expect(decoded.specification.applicability.guard).toBeUndefined();
});

it('enforces the 32KiB encoded increment separately from source bytes and preserves business capacity', () => {
  const spec = specification();
  const guard = sealCapabilityGuard(syntheticCapabilityGuardSource(' '.repeat(32 * 1024)));
  expect(GeneratedCapabilitySpecSchema.safeParse({ ...spec, applicability: { ...spec.applicability, guard } }).success).toBe(false);
  expect(() => sealCapabilityGuard(syntheticCapabilityGuardSource(' '.repeat(32 * 1024 + 1)))).toThrow();
  const escaped = sealCapabilityGuard(syntheticCapabilityGuardSource('\u0001'.repeat(6000)));
  expect(Buffer.byteLength(escaped.sourceUtf8)).toBe(6000);
  expect(GeneratedCapabilitySpecSchema.safeParse({ ...spec, applicability: { ...spec.applicability, guard: escaped } }).success).toBe(false);

  const full: GeneratedCapabilitySpec = {
    ...spec,
    programs: Array.from({ length: 4 }, (_, index) => ({
      programId: `program_${index}`,
      abi: 'JSON_PURE_V1',
      sourceUtf8: 'function transform(input) { return input; }',
    })),
    workflow: [
      { nodeId: 1, kind: 'read_evidence', next: 2 },
      ...Array.from({ length: 10 }, (_, index) => ({
        nodeId: index + 2,
        kind: 'compute' as const,
        programId: `program_${index % 4}`,
        input: { nodeId: index + 1 },
        outputSchema: spec.outputSchema,
        next: index + 3,
      })),
      { nodeId: 12, kind: 'emit_result', input: { nodeId: 11 }, next: null },
    ],
  };
  const padding = 256 * 1024 - Buffer.byteLength(canonicalJson(capabilitySpecificationBusinessProjection(full)));
  const first = 128 * 1024 - Buffer.byteLength(full.programs[0]!.sourceUtf8);
  full.programs[0]!.sourceUtf8 += ' '.repeat(first);
  full.programs[1]!.sourceUtf8 += ' '.repeat(padding - first);
  expect(Buffer.byteLength(canonicalJson(capabilitySpecificationBusinessProjection(full)))).toBe(262144);
  expect(GeneratedCapabilitySpecSchema.safeParse(full).success).toBe(true);
  expect(full.programs).toHaveLength(4);
  expect(full.workflow).toHaveLength(12);
  const tooLarge = structuredClone(full);
  tooLarge.programs[2]!.sourceUtf8 += ' ';
  expect(GeneratedCapabilitySpecSchema.safeParse(tooLarge).success).toBe(false);

  const maximum = revision(full);
  const overhead = Buffer.byteLength(canonicalJson({ ...maximum, specification: capabilitySpecificationBusinessProjection(full) })) - 262144;
  maximum.specification.programs[1]!.sourceUtf8 = maximum.specification.programs[1]!.sourceUtf8.slice(0, -overhead);
  maximum.programDigests.program_1 = createHash('sha256').update(maximum.specification.programs[1]!.sourceUtf8).digest('hex');
  expect(CapabilityRevisionSchema.safeParse(maximum).success).toBe(true);
  expect(capabilityRevisionWithinLimits(maximum)).toBe(true);
  maximum.specification.programs[2]!.sourceUtf8 += ' ';
  maximum.programDigests.program_2 = createHash('sha256').update(maximum.specification.programs[2]!.sourceUtf8).digest('hex');
  expect(capabilityRevisionWithinLimits(maximum)).toBe(false);
});

it.each([
  { name: 'ASCII', prefix: 'plain', emptyDescription: false },
  { name: 'escaped controls', prefix: '"\\\u0001\n', emptyDescription: true },
  { name: 'multibyte Unicode', prefix: '中文😀', emptyDescription: true },
])('keeps the exact encoded guard boundary for $name', ({ prefix, emptyDescription }) => {
  const spec = specification();
  if (emptyDescription) {
    spec.applicability.requiredInputs = [];
    spec.applicability.conditions = [];
    spec.applicability.exclusions = [];
  }
  const source = '/*' + prefix + '*/' + spec.applicability.guard.sourceUtf8;
  spec.applicability.guard = sealCapabilityGuard(syntheticCapabilityGuardSource(source));
  const business = Buffer.byteLength(canonicalJson(capabilitySpecificationBusinessProjection(spec)));
  const padding = 32 * 1024 - (Buffer.byteLength(canonicalJson(spec)) - business);
  const current = revision(spec);
  if (current.role !== 'TASK_METHOD') throw new Error('Expected the synthetic task method');
  for (const extra of [-1, 0, 1]) {
    const guard = sealCapabilityGuard(syntheticCapabilityGuardSource(source + ' '.repeat(padding + extra)));
    const candidate = { ...spec, applicability: { ...spec.applicability, guard } };
    expect(Buffer.byteLength(canonicalJson(candidate)) - business).toBe(32 * 1024 + extra);
    expect(GeneratedCapabilitySpecSchema.safeParse(candidate).success).toBe(extra <= 0);
    expect(capabilityRevisionWithinLimits({ ...current, specification: candidate })).toBe(extra <= 0);
  }
});
