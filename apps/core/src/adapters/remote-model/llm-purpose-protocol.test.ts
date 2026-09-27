import { expect, it } from 'vitest';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { createOpaqueModelRequestAliases } from '../../modules/context/opaque-model-request-alias.js';
import { CognitionJsonModelAdapter } from '../cognition-model/cognition-json-adapter.js';
import { GuidanceJsonProposalAdapter } from '../evolution-guidance/guidance-json-proposal.js';
import { EvidenceAnswerJsonAdapter } from './evidence-answer-json-adapter.js';

it.each(
  (['OPENAI_COMPATIBLE', 'OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const).flatMap((adapterKind) =>
    (['json_schema', 'json_object'] as const).map((structuredOutput) => ({ adapterKind, structuredOutput })),
  ),
)('preserves all purpose validators across $adapterKind / $structuredOutput', async ({ adapterKind, structuredOutput }) => {
  const endpointUrl = 'https://model.example/selected-protocol';
  let payload: unknown;
  const sent: string[] = [];
  const config = {
    endpointUrl,
    destination: freezeModelDestination(endpointUrl)!,
    modelId: 'exact-model',
    credentialSecret: null,
    inputBudgetTokens: 16000,
    outputBudgetTokens: 4096,
    adapterKind,
    structuredOutput,
    transport: async (_url: string, init: { body: string }) => {
      sent.push(init.body);
      const text = JSON.stringify(payload);
      return Response.json(
        adapterKind === 'OPENAI_COMPATIBLE'
          ? { model: 'exact-model', choices: [{ message: { content: text } }] }
          : adapterKind === 'OPENAI_RESPONSES'
            ? {
                model: 'exact-model',
                status: 'completed',
                output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
              }
            : { type: 'message', role: 'assistant', model: 'exact-model', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
      );
    },
  };
  const options = () => ({ deadlineMs: Date.now() + 5000, signal: new AbortController().signal });
  const cognition = new CognitionJsonModelAdapter(config);
  const review = {
    requestId: 'review',
    answerEvidenceSpanId: 'answer',
    answerText: 'An independent example is missing.',
    target: { kind: 'JUDGMENT_REVISION' as const, judgmentRevisionId: 'revision' },
    normativeText: 'Check costs.',
    evidenceRequirements: ['Independent example'],
  };
  payload = { items: [{ kind: 'MISSING', requirementOrdinal: 0 }] };
  await expect(cognition.review(review, options())).resolves.toEqual(payload);
  payload = { items: [{ kind: 'MISSING', requirementOrdinal: 2 }] };
  await expect(cognition.review(review, options())).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });

  const relevance = {
    requestId: 'relevance',
    requirement: { role: 'SUPPORT' as const, description: 'Independent observation' },
    spans: [{ evidenceSpanId: 'span', sourceRevisionId: 'revision', bodyText: 'Synthetic observation.' }],
  };
  payload = { candidates: [{ evidenceSpanId: 'span', relation: 'SUPPORTS', coverage: 'PARTIAL' }] };
  await expect(cognition.reviewExternalEvidence(relevance, options())).resolves.toEqual(payload);
  payload = { candidates: [{ evidenceSpanId: 'unlisted', relation: 'SUPPORTS', coverage: 'PARTIAL' }] };
  await expect(cognition.reviewExternalEvidence(relevance, options())).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });

  const [alias, unavailable] = createOpaqueModelRequestAliases(2);
  const answer = new EvidenceAnswerJsonAdapter(config);
  const question = { question: 'How many trees?', retrievalMode: 'L1V0N0R0' as const, evidence: [{ alias: alias!, quote: 'Three trees.' }] };
  const validAnswer = { kind: 'ANSWER', claims: [{ text: 'Three trees.', citations: [alias] }] };
  payload = { result: validAnswer };
  await expect(answer.answer(question, options())).resolves.toMatchObject({ output: validAnswer, providerModel: 'exact-model' });
  payload = { result: { kind: 'ANSWER', claims: [{ text: 'Three trees.', citations: [unavailable] }] } };
  await expect(answer.answer(question, options())).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });

  const guidance = new GuidanceJsonProposalAdapter(config);
  const units = [1, 2, 3].map((id) => ({ signalId: `signal-${id}`, groupId: `group-${id}`, correctionText: 'Use the date stated by the user.' }));
  const proposal = {
    guidanceText: 'Read dates from user evidence.',
    signalIds: units.map((unit) => unit.signalId),
    issueFamily: 'DATE_MISREAD',
    prediction: 'Fewer wrong dates',
    risk: 'Overgeneralization',
    rationale: 'Repeated date corrections.',
  };
  payload = proposal;
  await expect(guidance.propose(units, options())).resolves.toEqual({ proposal, httpAttempts: 1 });
  payload = { ...proposal, signalIds: ['signal-1', 'signal-2', 'unlisted'] };
  await expect(guidance.propose(units, options())).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
  expect(sent).toHaveLength(8);
  for (const body of sent.map((body) => JSON.parse(body))) {
    if (adapterKind === 'OPENAI_RESPONSES') expect(body).toHaveProperty('input');
    if (adapterKind === 'ANTHROPIC_MESSAGES') expect(body).toHaveProperty('system');
    if (structuredOutput === 'json_object') expect(JSON.stringify(body)).toContain('No Markdown fences');
  }
});
