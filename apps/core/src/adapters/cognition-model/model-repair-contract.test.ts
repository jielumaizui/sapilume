import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildProfileSmokeRequest } from '../../modules/cognition/cognition-model-port.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { OpenAiCompatibleCognitionModelAdapter } from './openai-compatible-adapter.js';

const valid = JSON.parse(readFileSync(new URL('../../../test-fixtures/cognition-model/valid-batch.json', import.meta.url), 'utf8')) as {
  interpretations: Record<string, unknown>[];
};
const interpretation = valid.interpretations[0]!;
const relation = { revisionId: 'candidate', kind: 'SUPPORTS', confidence: 0.8, explanation: null };
const boundary = { decision: 'WAIT_FOR_CONTEXT', reasonCode: 'OPEN_REFERENCE', openClaimSpanIds: ['smoke-span-1'], revisitTrigger: 'NEXT_COMPLETE_TURN' };
const standard = {
  payload: {
    trigger: { decisionDomain: 'orchard', situationSummary: 'Count trees', requiredCues: ['tree'], excludedCues: [] },
    judgmentMoves: [{ kind: 'CHECK', prompt: 'Count trees', materiality: 'REQUIRED' }],
    evidenceRequirements: [
      { role: 'SUPPORT', description: 'Count observation', acceptableSourceKindIds: ['FILE'], minIndependentGroups: 1, requiresObjectiveObservation: false },
    ],
    applicability: interpretation['applicability'],
    recommendedObservation: null,
  },
  authorEvidenceSpanId: null,
  applicabilityEvidenceSpanIds: ['smoke-span-1'],
};
const cases = [
  {
    name: 'applicability reference uniqueness',
    output: { interpretations: [{ ...interpretation, judgmentStandard: { ...standard, applicabilityEvidenceSpanIds: ['smoke-span-1', 'smoke-span-1'] } }] },
    issues: ['schema:interpretations.0.judgmentStandard.applicabilityEvidenceSpanIds:duplicate-values'],
  },
  ...['requiredCues', 'excludedCues'].map((field) => ({
    name: `${field} uniqueness after trimming`,
    output: {
      interpretations: [
        {
          ...interpretation,
          judgmentStandard: { ...standard, payload: { ...standard.payload, trigger: { ...standard.payload.trigger, [field]: ['tree', ' tree '] } } },
        },
      ],
    },
    issues: [`schema:interpretations.0.judgmentStandard.payload.trigger.${field}:duplicate-values`],
  })),
  {
    name: 'source kind uniqueness',
    output: {
      interpretations: [
        {
          ...interpretation,
          judgmentStandard: {
            ...standard,
            payload: {
              ...standard.payload,
              evidenceRequirements: [{ ...standard.payload.evidenceRequirements[0], acceptableSourceKindIds: ['FILE', 'FILE'] }],
            },
          },
        },
      ],
    },
    issues: ['schema:interpretations.0.judgmentStandard.payload.evidenceRequirements.0.acceptableSourceKindIds:duplicate-values'],
  },
  {
    name: 'unsafe UTC integer',
    output: { interpretations: [{ ...interpretation, temporalValidity: { kind: 'EFFECTIVE_FROM', effectiveFromMs: Number.MAX_SAFE_INTEGER + 1 } }] },
    issues: [
      'schema:interpretations.0.temporalValidity.effectiveFromMs:too_big',
      'schema:interpretations.0.temporalValidity.effectiveFromMs:unsafe-utc-milliseconds',
    ],
  },
  {
    name: 'relation byte limit',
    output: { interpretations: [{ ...interpretation, relations: [{ ...relation, explanation: '中'.repeat(342) }] }] },
    issues: ['schema:interpretations.0.relations.0.explanation:utf8-byte-limit'],
  },
  {
    name: 'relation revision uniqueness',
    output: { interpretations: [{ ...interpretation, relations: [relation, { ...relation, confidence: 0.5 }] }] },
    issues: ['schema:interpretations.0.relations:duplicate-revision-references'],
  },
  {
    name: 'topic byte limit',
    output: { ...valid, topicSuggestions: ['中'.repeat(171)] },
    issues: ['schema:topicSuggestions.0:utf8-byte-limit'],
  },
  {
    name: 'topic uniqueness after trimming',
    output: { ...valid, topicSuggestions: ['topic', ' topic '] },
    issues: ['schema:topicSuggestions:duplicate-values'],
  },
  {
    name: 'waiting trigger required',
    output: { ...valid, windowBoundaryReview: { ...boundary, revisitTrigger: null } },
    issues: ['schema:windowBoundaryReview:wait-iff-revisit-trigger'],
  },
  {
    name: 'nonwaiting trigger forbidden',
    output: { ...valid, windowBoundaryReview: { ...boundary, decision: 'CLOSE', openClaimSpanIds: [] } },
    issues: ['schema:windowBoundaryReview:wait-iff-revisit-trigger'],
  },
  {
    name: 'waiting claims required',
    output: { ...valid, windowBoundaryReview: { ...boundary, openClaimSpanIds: [] } },
    issues: ['schema:windowBoundaryReview:wait-iff-open-claims'],
  },
  {
    name: 'nonwaiting claims forbidden',
    output: { ...valid, windowBoundaryReview: { ...boundary, decision: 'KEEP_OPEN', revisitTrigger: null } },
    issues: ['schema:windowBoundaryReview:wait-iff-open-claims'],
  },
  {
    name: 'open claim uniqueness',
    output: { ...valid, windowBoundaryReview: { ...boundary, openClaimSpanIds: ['smoke-span-1', 'smoke-span-1'] } },
    issues: ['schema:windowBoundaryReview:duplicate-values'],
  },
];

it.each(cases)('gives a safe actionable repair reason for $name and stops after one repair', async ({ output, issues }) => {
  for (const repaired of [true, false]) {
    const sent: Array<{ messages: Array<{ content: string }> }> = [];
    const endpointUrl = 'https://model.example/v1/chat/completions';
    const adapter = new OpenAiCompatibleCognitionModelAdapter({
      endpointUrl,
      destination: freezeModelDestination(endpointUrl)!,
      modelId: 'synthetic-contract',
      credentialSecret: null,
      inputBudgetTokens: 8192,
      outputBudgetTokens: 1024,
      transport: async (_url, init) => {
        const body = JSON.parse(init.body) as (typeof sent)[number];
        sent.push(body);
        const repair = JSON.parse(body.messages.at(-1)!.content) as { validationIssues?: string[] };
        const corrected = repaired && JSON.stringify(repair.validationIssues) === JSON.stringify(issues);
        return Response.json({ model: 'synthetic-contract', choices: [{ message: { content: JSON.stringify(corrected ? valid : output) } }] });
      },
    });
    const call = adapter.interpret(buildProfileSmokeRequest('contract'), { deadlineMs: Date.now() + 10_000, signal: new AbortController().signal });
    if (repaired) await expect(call).resolves.toMatchObject({ batch: valid, httpAttempts: 2, repairsUsed: 1 });
    else await expect(call).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1]!.messages.at(-1)!.content)).toMatchObject({ repair: true, validationIssues: issues });
    expect(sent[1]!.messages.at(-1)!.content).not.toContain('中');
  }
});
