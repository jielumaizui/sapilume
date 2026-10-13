import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { parseCapabilityBuildResult } from './capability-build-model.js';
import { CapabilityRevisionSchema, GeneratedCapabilitySpecSchema, isJsonSchemaSubset } from './capability-revision.js';

const hostileSchemas: readonly unknown[] = [
  { type: 'object', properties: {}, required: [], additionalProperties: true },
  { type: 'array', items: { type: 'null' }, maxItems: 10001 },
  { type: 'string', maxLength: 65537 },
  { type: 'number', minimum: Number.NaN },
  { type: 'object', properties: { constructor: { type: 'null' } }, required: [], additionalProperties: false },
  { $ref: '#/hidden' },
];
it.each(hostileSchemas.map((schema) => ({ schema })))('rejects an executable, unbounded or hostile schema: $schema', ({ schema }) =>
  expect(isJsonSchemaSubset(schema)).toBe(false),
);

it('rejects cyclic schema data without recursive traversal', () => {
  const schema: { type: string; maxItems: number; items?: unknown } = { type: 'array', maxItems: 1 };
  schema.items = schema;
  expect(isJsonSchemaSubset(schema)).toBe(false);
});

it('rejects backward edges, missing programmes, raw-input emission and schema-external view pointers', () => {
  const result = parseCapabilityBuildResult(syntheticCapabilityBuild());
  if (result.kind !== 'BUILT') throw new Error('Invalid synthetic provider output');
  const specification = result.specification;
  expect(
    GeneratedCapabilitySpecSchema.safeParse({
      ...specification,
      workflow: specification.workflow.map((node) => (node.nodeId === 2 ? { ...node, next: 1 } : node)),
    }).success,
  ).toBe(false);
  expect(GeneratedCapabilitySpecSchema.safeParse({ ...specification, programs: [] }).success).toBe(false);
  expect(
    GeneratedCapabilitySpecSchema.safeParse({
      ...specification,
      workflow: specification.workflow.map((node) => (node.kind === 'emit_result' ? { ...node, input: { nodeId: 1 } } : node)),
    }).success,
  ).toBe(false);
  expect(
    GeneratedCapabilitySpecSchema.safeParse({ ...specification, view: { components: [{ kind: 'question', title: 'Private field', path: '/oracle' }] } })
      .success,
  ).toBe(false);
  expect(
    GeneratedCapabilitySpecSchema.safeParse({
      ...specification,
      view: { components: [{ kind: 'iframe', title: 'Execute markup', url: 'https://example.test' }] },
    }).success,
  ).toBe(false);
});

it('binds programme source hashes and lineage identities in the immutable manifest', () => {
  const result = parseCapabilityBuildResult(syntheticCapabilityBuild());
  if (result.kind !== 'BUILT') throw new Error('Invalid synthetic provider output');
  const specification = result.specification;
  const revision = {
    capabilityId: randomUUID(),
    revisionId: randomUUID(),
    parentRevisionId: null,
    role: 'TASK_METHOD',
    specification,
    programDigests: Object.fromEntries(
      specification.programs.map(({ programId, sourceUtf8 }) => [programId, createHash('sha256').update(sourceUtf8).digest('hex')]),
    ),
    producerCutRef: 'a'.repeat(64),
    learningAttemptId: randomUUID(),
    lineageRefs: ['exact-native-revision-id'],
    runtimeContract: 'JSON_PURE_V1',
    digestContract: 'CANONICAL_JSON_V1',
    createdAtMs: 1,
  };
  expect(CapabilityRevisionSchema.safeParse(revision).success).toBe(true);
  expect(CapabilityRevisionSchema.safeParse({ ...revision, programDigests: { count_evidence: 'b'.repeat(64) } }).success).toBe(false);
  expect(CapabilityRevisionSchema.safeParse({ ...revision, lineageRefs: ['same', 'same'] }).success).toBe(false);
  expect(CapabilityRevisionSchema.safeParse({ ...revision, hostGrant: 'self-authorized' }).success).toBe(false);
});

it('accepts forward conditional paths only when all required inputs dominate their consumers', () => {
  const built = parseCapabilityBuildResult(syntheticCapabilityBuild());
  if (built.kind !== 'BUILT') throw new Error('fixture');
  const spec = built.specification;
  const graph = {
    ...spec,
    workflow: [
      { nodeId: 1, kind: 'read_evidence', next: 2 },
      {
        nodeId: 2,
        kind: 'compute',
        programId: 'count_evidence',
        input: { nodeId: 1 },
        outputSchema: spec.outputSchema,
        next: 3,
        branch: { path: '/count', equals: 1, next: 4 },
      },
      { nodeId: 3, kind: 'select_context', input: { nodeId: 1 }, next: 4 },
      { nodeId: 4, kind: 'emit_result', input: { nodeId: 2 }, next: null },
    ],
  };
  expect(GeneratedCapabilitySpecSchema.safeParse(graph).success).toBe(true);
  expect(
    GeneratedCapabilitySpecSchema.safeParse({
      ...graph,
      workflow: graph.workflow.map((node) => (node.nodeId === 4 ? { ...node, input: { nodeId: 3 } } : node)),
    }).success,
  ).toBe(false);
  expect(
    GeneratedCapabilitySpecSchema.safeParse({
      ...graph,
      workflow: graph.workflow.map((node) => (node.nodeId === 2 ? { ...node, branch: { path: '/count', equals: 1, next: 2 } } : node)),
    }).success,
  ).toBe(false);
});
