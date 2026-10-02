import { expect, it } from 'vitest';
import { syntheticLearningMethod } from '../../test-support/learning-method-fixture.js';
import { GeneratedCapabilitySpecSchema, GeneratedLearningMethodSpecSchema } from './capability-revision.js';

it('accepts a finite producer graph and refuses its internal nodes in TASK_METHOD', () => {
  const spec = syntheticLearningMethod();
  expect(GeneratedLearningMethodSpecSchema.safeParse(spec).success).toBe(true);
  expect(GeneratedLearningMethodSpecSchema.safeParse(syntheticLearningMethod(true)).success).toBe(true);
  expect(GeneratedCapabilitySpecSchema.safeParse(spec).success).toBe(false);
  expect(
    GeneratedLearningMethodSpecSchema.safeParse({
      ...spec,
      workflow: spec.workflow.map((node) =>
        node.kind === 'compute' && node.nodeId === 2 ? { ...node, branch: { path: '/instruction', equals: 'Stop: no input.', next: 6 } } : node,
      ),
    }).success,
  ).toBe(false);
});

it.each(['BACKWARD', 'UNREACHABLE', 'MISSING_PROGRAM', 'ACTIVATION_PORT', 'HIDDEN_PORT', 'FOUR_CANDIDATES'])(
  'rejects %s at the actual manifest boundary',
  (fault) => {
    const spec = syntheticLearningMethod();
    const workflow: unknown[] = spec.workflow.map((node) => ({ ...node }));
    if (fault === 'BACKWARD') workflow[1] = { ...spec.workflow[1], branch: { path: '/instruction', equals: '', next: 1 } };
    if (fault === 'UNREACHABLE') workflow[0] = { ...spec.workflow[0], next: 3 };
    if (fault === 'MISSING_PROGRAM') workflow[1] = { ...spec.workflow[1], programId: 'missing' };
    if (fault === 'ACTIVATION_PORT') workflow[3] = { ...spec.workflow[3], kind: 'activate' };
    if (fault === 'HIDDEN_PORT') workflow[3] = { ...spec.workflow[3], kind: 'read_verification' };
    if (fault === 'FOUR_CANDIDATES')
      workflow.splice(1, 0, ...[2, 3, 4, 5].map((nodeId) => ({ nodeId, kind: 'submit_candidate', input: { nodeId: 1 }, next: nodeId + 1 })));
    expect(GeneratedLearningMethodSpecSchema.safeParse({ ...spec, workflow }).success).toBe(false);
  },
);
