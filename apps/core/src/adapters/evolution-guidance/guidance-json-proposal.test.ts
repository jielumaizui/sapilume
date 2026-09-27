import { describe, expect, it } from 'vitest';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { GuidanceJsonProposalAdapter, type GuidanceTrainingUnit } from './guidance-json-proposal.js';

const units: GuidanceTrainingUnit[] = [
  { signalId: 'signal-1', groupId: 'group-1', correctionText: 'The stated date was wrong.' },
  { signalId: 'signal-2', groupId: 'group-1', correctionText: 'The second date was also wrong.' },
  { signalId: 'signal-3', groupId: 'group-2', correctionText: 'Use the date stated by the user.' },
];

function adapter(transport: NonNullable<ConstructorParameters<typeof GuidanceJsonProposalAdapter>[0]['transport']>) {
  const endpointUrl = 'https://models.example.test/v1/chat/completions';
  const destination = freezeModelDestination(endpointUrl);
  if (destination === null) throw new Error('fixture destination invalid');
  return new GuidanceJsonProposalAdapter({
    endpointUrl,
    destination,
    modelId: 'model-1',
    credentialSecret: null,
    inputBudgetTokens: 8192,
    outputBudgetTokens: 512,
    transport,
  });
}

describe('guidance proposal adapter', () => {
  it.each(['invalid-envelope', 'exhausted-transient'] as const)('retains the exact send count for %s', async (failure) => {
    let sends = 0;
    const model = adapter(async () => {
      sends += 1;
      return sends === 1 || failure === 'exhausted-transient' ? new Response('', { status: 503 }) : Response.json({ model: 'model-1', choices: [] });
    });
    await expect(model.propose(units, { signal: new AbortController().signal, deadlineMs: Date.now() + 5000 })).rejects.toMatchObject({
      code: failure === 'invalid-envelope' ? 'MODEL_OUTPUT_INVALID' : 'MODEL_HTTP_TRANSIENT',
      attemptsUsed: failure === 'invalid-envelope' ? 2 : 3,
    });
    expect(sends).toBe(failure === 'invalid-envelope' ? 2 : 3);
  });
  it('uses the shared transport and counts each real send under one bounded proposal', async () => {
    let sends = 0;
    const facts: string[] = [];
    const model = adapter(async () => {
      sends += 1;
      return sends === 1
        ? new Response('', { status: 503 })
        : new Response(
            JSON.stringify({
              model: 'model-1',
              usage: { prompt_tokens: 41, completion_tokens: 19 },
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      guidanceText: 'Use the date directly stated in the user evidence.',
                      signalIds: units.map((unit) => unit.signalId),
                      issueFamily: 'DATE_MISREAD',
                      prediction: 'Fewer incorrect date interpretations',
                      risk: 'May overapply to vague dates',
                      rationale: 'The three corrections share a date interpretation pattern.',
                    }),
                  },
                },
              ],
            }),
            { status: 200 },
          );
    });
    const result = await model.propose(units, {
      signal: new AbortController().signal,
      deadlineMs: Date.now() + 5_000,
      attempt: {
        beforeSend: () => {
          facts.push('sent');
        },
        settle: (fact) => {
          facts.push(fact.state);
        },
      },
    });
    expect(result.httpAttempts).toBe(2);
    expect(result.proposal.signalIds).toEqual(['signal-1', 'signal-2', 'signal-3']);
    expect(facts).toEqual(['sent', 'FAILED', 'sent', 'COMPLETED']);
  });

  it('rejects an unlisted signal and never treats it as support', async () => {
    const model = adapter(
      async () =>
        new Response(
          JSON.stringify({
            model: 'model-1',
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    guidanceText: 'Check user dates.',
                    signalIds: ['signal-1', 'signal-2', 'unknown'],
                    issueFamily: 'DATE_MISREAD',
                    prediction: 'Improved dates',
                    risk: 'Overgeneralization',
                    rationale: 'Repeated corrections',
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        ),
    );
    await expect(model.propose(units, { signal: new AbortController().signal, deadlineMs: Date.now() + 5_000 })).rejects.toMatchObject({
      code: 'MODEL_OUTPUT_INVALID',
    });
  });
});
