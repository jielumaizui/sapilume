import { GeneratedLearningMethodSpecSchema, type JsonSchemaSubset, sealCapabilityGuard } from '../modules/evolution/capability-revision.js';
import { syntheticCapabilityGuardSource } from './capability-applicability-fixture.js';

const object = (properties: Record<string, JsonSchemaSubset>): JsonSchemaSubset => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const string: JsonSchemaSubset = { type: 'string', maxLength: 4000 };
export const learningCandidateRefSchema = object({ candidateId: string, digest: string });

/** A synthetic executable learner for mechanism tests, without qualification or benefit claims. */
export function syntheticLearningMethod(repair = false) {
  const workflow = [
    { nodeId: 1, kind: 'read_evidence', next: 2 },
    { nodeId: 2, kind: 'compute', programId: 'precheck', input: { nodeId: 1 }, outputSchema: object({ instruction: string }), next: 3 },
    { nodeId: 3, kind: 'infer', input: { nodeId: 2 }, next: 4 },
    { nodeId: 4, kind: 'submit_candidate', input: { nodeId: 3 }, next: 5 },
    {
      nodeId: 5,
      kind: 'run_training_trial',
      input: { nodeId: 4 },
      next: repair ? 8 : 6,
      ...(repair ? { branch: { path: '/passed', equals: true, next: 6 } } : {}),
    },
    { nodeId: 6, kind: 'compute', programId: 'select', input: { nodeId: 5 }, outputSchema: learningCandidateRefSchema, next: 7 },
    { nodeId: 7, kind: 'emit_result', input: { nodeId: 6 }, next: null },
    ...(repair
      ? [
          { nodeId: 8, kind: 'infer', input: { nodeId: 5 }, next: 9 },
          { nodeId: 9, kind: 'submit_candidate', input: { nodeId: 8 }, next: 10 },
          { nodeId: 10, kind: 'run_training_trial', input: { nodeId: 9 }, next: 11 },
          { nodeId: 11, kind: 'compute', programId: 'select', input: { nodeId: 10 }, outputSchema: learningCandidateRefSchema, next: 12 },
          { nodeId: 12, kind: 'emit_result', input: { nodeId: 11 }, next: null },
        ]
      : []),
  ];
  return GeneratedLearningMethodSpecSchema.parse({
    title: 'Synthetic input precheck learner',
    problemClass: 'LEARNING_METHOD_V1',
    inputSchema: object({ evidence: { type: 'array', maxItems: 22, items: object({ alias: string, role: string, quote: string }) } }),
    outputSchema: learningCandidateRefSchema,
    applicability: {
      requiredInputs: ['Current training evidence'],
      conditions: ['Synthetic mechanism test'],
      exclusions: ['Independent benefit evidence'],
      guard: sealCapabilityGuard(syntheticCapabilityGuardSource()),
    },
    workflow,
    programs: [
      {
        programId: 'precheck',
        abi: 'JSON_PURE_V1',
        sourceUtf8:
          'function transform(input) { return {instruction: input.evidence.length > 0 ? "Check input before building the candidate." : "Stop: no input."}; }',
      },
      { programId: 'select', abi: 'JSON_PURE_V1', sourceUtf8: 'function transform(input) { return {candidateId:input.candidateId,digest:input.digest}; }' },
    ],
    view: { components: [{ kind: 'card', title: 'Selected candidate', fields: [{ label: 'Candidate', path: '/candidateId' }] }] },
    changeExplanation: 'An executed precheck programme supplies structured input to the next actual model build.',
  });
}
export function syntheticLearningMethodBuild(repair = false) {
  const { inputSchema, outputSchema, workflow, ...rest } = syntheticLearningMethod(repair);
  return {
    kind: 'BUILT',
    specification: {
      ...rest,
      applicability: { ...rest.applicability, guard: syntheticCapabilityGuardSource(rest.applicability.guard.sourceUtf8) },
      inputSchemaJson: JSON.stringify(inputSchema),
      outputSchemaJson: JSON.stringify(outputSchema),
      workflow: workflow.map((node) => {
        if (node.kind !== 'compute') return node;
        const { outputSchema, ...value } = node;
        return { ...value, outputSchemaJson: JSON.stringify(outputSchema) };
      }),
    },
  };
}
