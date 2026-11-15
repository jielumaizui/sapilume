import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../../support/canonical-json.js';
import { CAPABILITY_APPLICABILITY_GUARD_CONTRACT, CAPABILITY_GUARD_BYTES } from '../action/applicability-guard-contract.js';
import { type ResultViewSpec, ResultViewSpecSchema } from '../action/result-view.js';
import { ProblemSourceRefSchema } from '../cognition/problem-thread.js';

/** Original 256KiB specification plus 8KiB revision metadata, with a separate bounded guard increment. */
export const CAPABILITY_MANIFEST_MAX_BYTES = 264 * 1024 + CAPABILITY_GUARD_BYTES;

export type JsonSchemaSubset =
  | { type: 'object'; properties: Record<string, JsonSchemaSubset>; required: string[]; additionalProperties: false }
  | { type: 'array'; items: JsonSchemaSubset; maxItems: number }
  | { type: 'string'; maxLength: number; enum?: string[] }
  | { type: 'number'; minimum?: number; maximum?: number; enum?: number[] }
  | { type: 'boolean' | 'null' };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const safeKey = (value: string) => value.length > 0 && value.length <= 128 && !['__proto__', 'constructor', 'prototype'].includes(value);

/** Validate a finite JSON schema tree without recursive parsing or external references. */
export function isJsonSchemaSubset(value: unknown): value is JsonSchemaSubset {
  const stack = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (item.depth > 8 || ++nodes > 64 || !record(item.value)) return false;
    const schema = item.value;
    let allowed: string[];
    switch (schema.type) {
      case 'object': {
        allowed = ['type', 'properties', 'required', 'additionalProperties'];
        if (!record(schema.properties) || !Array.isArray(schema.required) || schema.additionalProperties !== false) return false;
        const keys = Object.keys(schema.properties);
        if (
          keys.length > 32 ||
          keys.some((key) => !safeKey(key)) ||
          schema.required.length > keys.length ||
          new Set(schema.required).size !== schema.required.length ||
          schema.required.some((key) => typeof key !== 'string' || !Object.hasOwn(schema.properties as object, key))
        )
          return false;
        for (const child of Object.values(schema.properties)) stack.push({ value: child, depth: item.depth + 1 });
        break;
      }
      case 'array':
        allowed = ['type', 'items', 'maxItems'];
        if (!Number.isSafeInteger(schema.maxItems) || (schema.maxItems as number) < 0 || (schema.maxItems as number) > 10_000) return false;
        stack.push({ value: schema.items, depth: item.depth + 1 });
        break;
      case 'string':
        allowed = ['type', 'maxLength', 'enum'];
        if (
          !Number.isSafeInteger(schema.maxLength) ||
          (schema.maxLength as number) < 0 ||
          (schema.maxLength as number) > 65536 ||
          (schema.enum !== undefined &&
            (!Array.isArray(schema.enum) ||
              schema.enum.length < 1 ||
              schema.enum.length > 32 ||
              schema.enum.some((x) => typeof x !== 'string' || x.length > (schema.maxLength as number))))
        )
          return false;
        break;
      case 'number':
        allowed = ['type', 'minimum', 'maximum', 'enum'];
        if (
          [schema.minimum, schema.maximum].some((x) => x !== undefined && (typeof x !== 'number' || !Number.isFinite(x))) ||
          (typeof schema.minimum === 'number' && typeof schema.maximum === 'number' && schema.minimum > schema.maximum) ||
          (schema.enum !== undefined &&
            (!Array.isArray(schema.enum) ||
              schema.enum.length < 1 ||
              schema.enum.length > 32 ||
              schema.enum.some((x) => typeof x !== 'number' || !Number.isFinite(x))))
        )
          return false;
        break;
      case 'boolean':
      case 'null':
        allowed = ['type'];
        break;
      default:
        return false;
    }
    if (Object.keys(schema).some((key) => !allowed.includes(key))) return false;
  }
  return true;
}

export const JsonSchemaSubsetSchema = z.custom<JsonSchemaSubset>(isJsonSchemaSubset, 'bounded JSON schema required');

export function matchesJsonSchema(value: unknown, schema: JsonSchemaSubset): boolean {
  const stack = [{ value, schema }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    switch (item.schema.type) {
      case 'object': {
        if (!record(item.value) || item.schema.required.some((key) => !Object.hasOwn(item.value as object, key))) return false;
        for (const [key, child] of Object.entries(item.value)) {
          if (!Object.hasOwn(item.schema.properties, key)) return false;
          stack.push({ value: child, schema: item.schema.properties[key]! });
        }
        break;
      }
      case 'array':
        if (!Array.isArray(item.value) || item.value.length > item.schema.maxItems) return false;
        for (const child of item.value) stack.push({ value: child, schema: item.schema.items });
        break;
      case 'string':
        if (
          typeof item.value !== 'string' ||
          item.value.length > item.schema.maxLength ||
          (item.schema.enum !== undefined && !item.schema.enum.includes(item.value))
        )
          return false;
        break;
      case 'number':
        if (
          typeof item.value !== 'number' ||
          !Number.isFinite(item.value) ||
          (item.schema.minimum !== undefined && item.value < item.schema.minimum) ||
          (item.schema.maximum !== undefined && item.value > item.schema.maximum) ||
          (item.schema.enum !== undefined && !item.schema.enum.includes(item.value))
        )
          return false;
        break;
      case 'boolean':
        if (typeof item.value !== 'boolean') return false;
        break;
      case 'null':
        if (item.value !== null) return false;
        break;
    }
  }
  return true;
}

const Label = z.string().min(1).max(120);

export function schemaAtPointer(schema: JsonSchemaSubset, pointer: string): JsonSchemaSubset | null {
  let current = schema;
  const keys =
    pointer === ''
      ? []
      : pointer
          .slice(1)
          .split('/')
          .map((key) => key.replace(/~1/gu, '/').replace(/~0/gu, '~'));
  for (const key of keys) {
    if (current.type === 'object' && Object.hasOwn(current.properties, key)) current = current.properties[key]!;
    else if (current.type === 'array' && /^(0|[1-9][0-9]{0,3})$/u.test(key)) current = current.items;
    else return null;
  }
  return current;
}

function validView(view: ResultViewSpec, schema: JsonSchemaSubset): boolean {
  for (const component of view.components) {
    if (component.kind === 'card') {
      if (component.fields.some(({ path }) => schemaAtPointer(schema, path) === null)) return false;
      continue;
    }
    const selected = schemaAtPointer(schema, component.path);
    if (selected === null) return false;
    if (component.kind === 'table') {
      if (selected.type !== 'array' || selected.items.type !== 'object' || component.columns.some(({ path }) => schemaAtPointer(selected.items, path) === null))
        return false;
    } else if (component.kind === 'timeline') {
      if (
        selected.type !== 'array' ||
        schemaAtPointer(selected.items, component.timePath)?.type !== 'string' ||
        schemaAtPointer(selected.items, component.textPath)?.type !== 'string'
      )
        return false;
    } else if (component.kind === 'evidence') {
      if (selected.type !== 'array' || selected.items.type !== 'string') return false;
    } else if (selected.type !== 'string') return false;
  }
  return true;
}

const NodeId = z.number().int().min(1).max(12);
const ProgramId = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/u);
const ComputeInput = z.object({ nodeId: NodeId }).strict();
export const CapabilityDependencyRefSchema = z
  .object({ capabilityId: z.string().uuid(), revisionId: z.string().uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/u) })
  .strict();
export type CapabilityDependencyRef = z.infer<typeof CapabilityDependencyRefSchema>;

export const ForwardBranchSchema = z
  .object({
    path: z
      .string()
      .max(512)
      .regex(/^(|\/(?:[^~]|~[01])*)$/u),
    equals: z.union([z.string().max(400), z.number().finite(), z.boolean(), z.null()]),
    next: NodeId,
  })
  .strict();
export const WorkflowNodeSchema = z.discriminatedUnion('kind', [
  z.object({ nodeId: NodeId, kind: z.literal('read_evidence'), next: NodeId }).strict(),
  z
    .object({
      nodeId: NodeId,
      kind: z.literal('compute'),
      programId: ProgramId,
      input: ComputeInput,
      outputSchema: JsonSchemaSubsetSchema,
      next: NodeId,
      branch: ForwardBranchSchema.optional(),
    })
    .strict(),
  z
    .object({
      nodeId: NodeId,
      kind: z.literal('invoke_capability'),
      dependencyRevisionId: z.string().uuid(),
      input: ComputeInput,
      outputSchema: JsonSchemaSubsetSchema,
      next: NodeId,
    })
    .strict(),
  z.object({ nodeId: NodeId, kind: z.literal('select_context'), input: ComputeInput, next: NodeId }).strict(),
  z
    .object({
      nodeId: NodeId,
      kind: z.literal('infer'),
      input: ComputeInput,
      instruction: z.string().min(1).max(4000),
      outputSchema: JsonSchemaSubsetSchema,
      next: NodeId,
      branch: ForwardBranchSchema.optional(),
    })
    .strict(),
  z
    .object({
      nodeId: NodeId,
      kind: z.literal('request_observation'),
      input: ComputeInput,
      questionPath: z
        .string()
        .max(512)
        .regex(/^(|\/(?:[^~]|~[01])*)$/u),
      next: NodeId,
    })
    .strict(),
  z.object({ nodeId: NodeId, kind: z.literal('emit_result'), input: ComputeInput, next: z.null() }).strict(),
]);
export const CapabilityGuardSourceSchema = z
  .object({
    contract: z.literal(CAPABILITY_APPLICABILITY_GUARD_CONTRACT),
    programId: ProgramId,
    sourceUtf8: z
      .string()
      .min(1)
      .refine((source) => Buffer.byteLength(source) <= CAPABILITY_GUARD_BYTES),
    abi: z.literal('JSON_PURE_V1'),
  })
  .strict();
export const CapabilityGuardArtifactSchema = CapabilityGuardSourceSchema.extend({
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
}).superRefine((guard, context) => {
  if (guard.digest !== createHash('sha256').update(guard.sourceUtf8).digest('hex'))
    context.addIssue({ code: 'custom', message: 'guard source digest mismatch' });
});
/** The builder freezes source bytes; a model never supplies its own hash assertion. */
export function sealCapabilityGuard(source: z.infer<typeof CapabilityGuardSourceSchema>) {
  const parsed = CapabilityGuardSourceSchema.parse(source);
  return CapabilityGuardArtifactSchema.parse({ ...parsed, digest: createHash('sha256').update(parsed.sourceUtf8).digest('hex') });
}
const ApplicabilityFields = {
  requiredInputs: z.array(Label).max(12),
  conditions: z.array(z.string().max(400)).max(12),
  exclusions: z.array(z.string().max(400)).max(12),
};
const ExecutableApplicabilitySchema = z.object({ ...ApplicabilityFields, guard: CapabilityGuardArtifactSchema }).strict();
const HistoricalApplicabilitySchema = z.object({ ...ApplicabilityFields, guard: CapabilityGuardArtifactSchema.optional() }).strict();
/** Presentation metadata excludes executable source and remains the original three fields. */
export function capabilityApplicabilityDescription(value: z.infer<typeof HistoricalApplicabilitySchema>) {
  return { requiredInputs: value.requiredInputs, conditions: value.conditions, exclusions: value.exclusions };
}
function capabilityGuardIncrementBytes(spec: { applicability: z.infer<typeof HistoricalApplicabilitySchema> }): number {
  const guard = spec.applicability.guard;
  // The three required description fields make this an additional property in a nonempty object.
  return guard === undefined ? 0 : Buffer.byteLength(canonicalJson(guard)) + Buffer.byteLength(',"guard":');
}
function capabilitySpecificationWithinLimits(spec: { applicability: z.infer<typeof HistoricalApplicabilitySchema> }) {
  const fullBytes = Buffer.byteLength(canonicalJson(spec));
  const guardBytes = capabilityGuardIncrementBytes(spec);
  return fullBytes - guardBytes <= 256 * 1024 && guardBytes <= CAPABILITY_GUARD_BYTES && fullBytes <= 288 * 1024;
}
const CapabilitySpecificationBaseSchema = z
  .object({
    title: z.string().min(1).max(160),
    problemClass: z.string().min(1).max(240),
    inputSchema: JsonSchemaSubsetSchema,
    outputSchema: JsonSchemaSubsetSchema,
    applicability: HistoricalApplicabilitySchema,
    workflow: z.array(WorkflowNodeSchema).min(3).max(12),
    dependencies: z.array(CapabilityDependencyRefSchema).min(1).max(12).optional(),
    programs: z
      .array(
        z
          .object({
            programId: ProgramId,
            sourceUtf8: z
              .string()
              .min(1)
              .refine((s) => Buffer.byteLength(s) <= 128 * 1024),
            abi: z.literal('JSON_PURE_V1'),
          })
          .strict(),
      )
      .max(4),
    view: ResultViewSpecSchema,
    changeExplanation: z.string().min(1).max(1600),
  })
  .strict();
function validateTaskSpecification(spec: z.infer<typeof CapabilitySpecificationBaseSchema>, context: z.RefinementCtx) {
  const ids = new Set(spec.programs.map(({ programId }) => programId));
  const used = new Set<string>();
  const dependencies = new Map((spec.dependencies ?? []).map((ref) => [ref.revisionId, ref]));
  const invoked = new Set<string>();
  let valid = ids.size === spec.programs.length && dependencies.size === (spec.dependencies?.length ?? 0) && validView(spec.view, spec.outputSchema);
  for (let index = 0; index < spec.workflow.length; index += 1) {
    const node = spec.workflow[index]!;
    const last = index === spec.workflow.length - 1;
    if (
      node.nodeId !== index + 1 ||
      (node.kind === 'read_evidence' && index !== 0) ||
      (node.kind === 'emit_result' && !last) ||
      (node.kind !== 'emit_result' && last) ||
      (node.next !== null && (node.next <= node.nodeId || node.next > spec.workflow.length))
    )
      valid = false;
    if (node.kind !== 'read_evidence' && (node.input.nodeId >= node.nodeId || node.input.nodeId < 1)) valid = false;
    if (node.kind === 'compute') {
      if (!ids.has(node.programId)) valid = false;
      used.add(node.programId);
    }
    if (node.kind === 'invoke_capability') {
      if (!dependencies.has(node.dependencyRevisionId)) valid = false;
      invoked.add(node.dependencyRevisionId);
    }
    if (node.kind === 'emit_result' && !['compute', 'invoke_capability', 'infer'].includes(spec.workflow[node.input.nodeId - 1]?.kind ?? '')) valid = false;
    if ((node.kind === 'compute' || node.kind === 'infer') && node.branch !== undefined) {
      const condition = schemaAtPointer(node.outputSchema, node.branch.path);
      if (condition === null || !matchesJsonSchema(node.branch.equals, condition)) valid = false;
    }
  }
  if (spec.workflow[0]?.kind !== 'read_evidence' || used.size !== ids.size || invoked.size !== dependencies.size || !validForwardWorkflow(spec.workflow))
    valid = false;
  if (!valid || (spec.applicability.guard !== undefined && ids.has(spec.applicability.guard.programId)) || !capabilitySpecificationWithinLimits(spec))
    context.addIssue({ code: 'custom', message: 'capability graph, schema, programme or view binding invalid' });
}
const HistoricalTaskSpecificationSchema = CapabilitySpecificationBaseSchema.superRefine(validateTaskSpecification);
export const GeneratedCapabilitySpecSchema = CapabilitySpecificationBaseSchema.extend({ applicability: ExecutableApplicabilitySchema }).superRefine(
  validateTaskSpecification,
);
/** Every input must dominate its consumer on every admitted forward path. */
export function validForwardWorkflow(
  nodes: readonly { nodeId: number; kind: string; input?: { nodeId: number }; next: number | null; branch?: { next: number } | undefined }[],
): boolean {
  const parents = new Map<number, number[]>(),
    dominators = new Map<number, Set<number>>();
  for (const node of nodes) {
    const incoming = parents.get(node.nodeId) ?? [];
    if (node.nodeId !== 1 && incoming.length === 0) return false;
    const shared = new Set(dominators.get(incoming[0] ?? 0) ?? []);
    for (const parent of incoming.slice(1)) for (const id of shared) if (!dominators.get(parent)?.has(id)) shared.delete(id);
    if (node.input !== undefined && !shared.has(node.input.nodeId)) return false;
    shared.add(node.nodeId);
    dominators.set(node.nodeId, shared);
    for (const next of [node.next, node.branch?.next]) {
      if (next == null) continue;
      if (next <= node.nodeId || next > nodes.length) return false;
      parents.set(next, [...(parents.get(next) ?? []), node.nodeId]);
    }
  }
  return true;
}

export type GeneratedCapabilitySpec = z.infer<typeof GeneratedCapabilitySpecSchema>;

const LearningNodeSchema = z.discriminatedUnion('kind', [
  z.object({ nodeId: NodeId, kind: z.literal('read_evidence'), next: NodeId }).strict(),
  z
    .object({
      nodeId: NodeId,
      kind: z.literal('compute'),
      programId: ProgramId,
      input: ComputeInput,
      outputSchema: JsonSchemaSubsetSchema,
      next: NodeId,
      branch: ForwardBranchSchema.optional(),
    })
    .strict(),
  z.object({ nodeId: NodeId, kind: z.literal('infer'), input: ComputeInput, next: NodeId, branch: ForwardBranchSchema.optional() }).strict(),
  z.object({ nodeId: NodeId, kind: z.literal('submit_candidate'), input: ComputeInput, next: NodeId }).strict(),
  z.object({ nodeId: NodeId, kind: z.literal('run_training_trial'), input: ComputeInput, next: NodeId, branch: ForwardBranchSchema.optional() }).strict(),
  z.object({ nodeId: NodeId, kind: z.literal('emit_result'), input: ComputeInput, next: z.null() }).strict(),
]);

/** A learner can change a finite producer graph, but has no evaluator or activation node. */
const LearningSpecificationBaseSchema = z
  .object({
    ...CapabilitySpecificationBaseSchema.shape,
    workflow: z.array(LearningNodeSchema).min(4).max(12),
    dependencies: z.array(CapabilityDependencyRefSchema).max(0).optional(),
  })
  .strict();
function validateLearningSpecification(spec: z.infer<typeof LearningSpecificationBaseSchema>, context: z.RefinementCtx) {
  const programs = new Set(spec.programs.map(({ programId }) => programId));
  const used = new Set<string>(),
    reachable = new Set([1]);
  const parents = new Map<number, number[]>(),
    dominators = new Map<number, Set<number>>();
  let submits = 0,
    trials = 0;
  let valid = programs.size === spec.programs.length && validView(spec.view, spec.outputSchema);
  for (const [index, node] of spec.workflow.entries()) {
    const last = index === spec.workflow.length - 1;
    if (node.nodeId !== index + 1 || !reachable.has(node.nodeId) || (node.kind === 'read_evidence') !== (index === 0) || (last && node.kind !== 'emit_result'))
      valid = false;
    const incoming = parents.get(node.nodeId) ?? [];
    const shared = index === 0 ? new Set<number>() : new Set(dominators.get(incoming[0] ?? 0) ?? []);
    for (const parent of incoming.slice(1)) for (const id of shared) if (!dominators.get(parent)?.has(id)) shared.delete(id);
    if (node.kind !== 'read_evidence' && !shared.has(node.input.nodeId)) valid = false;
    shared.add(node.nodeId);
    dominators.set(node.nodeId, shared);
    if (node.kind !== 'read_evidence' && node.input.nodeId >= node.nodeId) valid = false;
    if (node.next !== null) {
      if (node.next <= node.nodeId || node.next > spec.workflow.length) valid = false;
      reachable.add(node.next);
      parents.set(node.next, [...(parents.get(node.next) ?? []), node.nodeId]);
    }
    if ('branch' in node && node.branch !== undefined) {
      if (node.branch.next <= node.nodeId || node.branch.next > spec.workflow.length) valid = false;
      reachable.add(node.branch.next);
      parents.set(node.branch.next, [...(parents.get(node.branch.next) ?? []), node.nodeId]);
    }
    if (node.kind === 'compute') {
      used.add(node.programId);
      if (!programs.has(node.programId)) valid = false;
    }
    if (node.kind === 'submit_candidate') submits += 1;
    if (node.kind === 'run_training_trial') trials += 1;
    if (node.kind === 'emit_result' && !['compute', 'submit_candidate', 'run_training_trial'].includes(spec.workflow[node.input.nodeId - 1]?.kind ?? ''))
      valid = false;
  }
  if (
    submits < 1 ||
    submits > 3 ||
    trials < 1 ||
    trials > 3 ||
    used.size !== programs.size ||
    !valid ||
    (spec.applicability.guard !== undefined && programs.has(spec.applicability.guard.programId)) ||
    !capabilitySpecificationWithinLimits(spec)
  )
    context.addIssue({ code: 'custom', message: 'learning graph must be finite, reachable and producer-only' });
}
const HistoricalLearningSpecificationSchema = LearningSpecificationBaseSchema.superRefine(validateLearningSpecification);
export const GeneratedLearningMethodSpecSchema = LearningSpecificationBaseSchema.extend({ applicability: ExecutableApplicabilitySchema }).superRefine(
  validateLearningSpecification,
);
export type GeneratedLearningMethodSpec = z.infer<typeof GeneratedLearningMethodSpecSchema>;

interface CapabilityRevisionIdentity {
  readonly capabilityId: string;
  readonly revisionId: string;
  readonly parentRevisionId: string | null;
  readonly programDigests: Readonly<Record<string, string>>;
  readonly producerCutRef: string;
  readonly learningAttemptId: string;
  readonly lineageRefs: readonly string[];
  readonly runtimeContract: 'JSON_PURE_V1';
  readonly digestContract: 'CANONICAL_JSON_V1';
  readonly createdAtMs: number;
}
export type CapabilityRevision = CapabilityRevisionIdentity &
  (
    | { readonly role: 'TASK_METHOD'; readonly specification: GeneratedCapabilitySpec }
    | { readonly role: 'LEARNING_METHOD'; readonly specification: GeneratedLearningMethodSpec }
  );
const RevisionIdentityShape = {
  capabilityId: z.string().uuid(),
  revisionId: z.string().uuid(),
  parentRevisionId: z.string().uuid().nullable(),
  programDigests: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/u)),
  producerCutRef: z.string().regex(/^[a-f0-9]{64}$/u),
  learningAttemptId: z.string().uuid(),
  lineageRefs: z.array(ProblemSourceRefSchema.shape.sourceRevisionId).min(1).max(64),
  runtimeContract: z.literal('JSON_PURE_V1'),
  digestContract: z.literal('CANONICAL_JSON_V1'),
  createdAtMs: z.number().int().nonnegative(),
};
const HistoricalRevisionBaseSchema = z.discriminatedUnion('role', [
  z.object({ ...RevisionIdentityShape, role: z.literal('TASK_METHOD'), specification: HistoricalTaskSpecificationSchema }).strict(),
  z.object({ ...RevisionIdentityShape, role: z.literal('LEARNING_METHOD'), specification: HistoricalLearningSpecificationSchema }).strict(),
]);
function validateRevisionIdentity(revision: z.infer<typeof HistoricalRevisionBaseSchema>, context: z.RefinementCtx) {
  if (
    new Set(revision.lineageRefs).size !== revision.lineageRefs.length ||
    Object.keys(revision.programDigests).length !== revision.specification.programs.length ||
    revision.specification.programs.some(
      ({ programId, sourceUtf8 }) => revision.programDigests[programId] !== createHash('sha256').update(sourceUtf8).digest('hex'),
    )
  )
    context.addIssue({ code: 'custom', message: 'capability programme or lineage identity invalid' });
}
/** Stored immutable bodies remain readable; this decoder is never an execution admission. */
export const HistoricalCapabilityRevisionSchema = HistoricalRevisionBaseSchema.superRefine(validateRevisionIdentity);
export type HistoricalCapabilityRevision = CapabilityRevisionIdentity &
  (
    | { readonly role: 'TASK_METHOD'; readonly specification: z.infer<typeof HistoricalTaskSpecificationSchema> }
    | { readonly role: 'LEARNING_METHOD'; readonly specification: z.infer<typeof HistoricalLearningSpecificationSchema> }
  );
export const CapabilityRevisionSchema = z
  .discriminatedUnion('role', [
    z.object({ ...RevisionIdentityShape, role: z.literal('TASK_METHOD'), specification: GeneratedCapabilitySpecSchema }).strict(),
    z.object({ ...RevisionIdentityShape, role: z.literal('LEARNING_METHOD'), specification: GeneratedLearningMethodSpecSchema }).strict(),
  ])
  .superRefine(validateRevisionIdentity);
/** Decode current bodies once; historical-only bodies remain unavailable and corrupt bodies still throw. */
export function decodeExecutableCapabilityRevision(value: unknown): CapabilityRevision | null {
  const current = CapabilityRevisionSchema.safeParse(value);
  if (current.success) return current.data;
  HistoricalCapabilityRevisionSchema.parse(value);
  return null;
}
export const capabilityDigest = (revision: HistoricalCapabilityRevision): string => createHash('sha256').update(canonicalJson(revision)).digest('hex');
export function capabilityRevisionWithinLimits(revision: HistoricalCapabilityRevision): boolean {
  const fullBytes = Buffer.byteLength(canonicalJson(revision));
  const guardBytes = capabilityGuardIncrementBytes(revision.specification);
  return fullBytes - guardBytes <= 262144 && guardBytes <= CAPABILITY_GUARD_BYTES && fullBytes <= 294912;
}
