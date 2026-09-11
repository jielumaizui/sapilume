import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { OpenAiCompatibleEvidenceAnswerAdapter } from '../src/adapters/remote-model/openai-compatible-evidence-answer-adapter.js';
import { createOpaqueModelRequestAliases } from '../src/modules/context/opaque-model-request-alias.js';
import { freezeModelDestination } from '../src/modules/user-control/user-control-contract.js';

const EVIDENCE_SPANS = 100;
const WARMUPS = 3;
const SAMPLES = 30;
const LOCAL_P95_BUDGET_MS = 25;
const LOCAL_P99_BUDGET_MS = 50;
const EVENT_LOOP_P99_BUDGET_MS = 50;
const RSS_BUDGET_BYTES = 64 * 1024 * 1024;
const OUTBOUND_BODY_BUDGET_BYTES = 256 * 1024;
const RESPONSE_BODY_BUDGET_BYTES = 16 * 1024;

function percentile(samples: readonly number[], value: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * value) - 1)]!;
}

it('serializes and validates a fixed 100-span Evidence Answer workload locally', async () => {
  const aliases = createOpaqueModelRequestAliases(EVIDENCE_SPANS);
  const evidence = aliases.map((alias, index) => ({
    alias,
    quote: `Evidence ${String(index).padStart(3, '0')}: ${'grounded '.repeat(48)}`,
  }));
  const responseBody = JSON.stringify({
    model: 'evidence-answer-performance-v1',
    system_fingerprint: 'synthetic-performance-artifact',
    choices: [
      {
        message: {
          content: JSON.stringify({
            result: {
              kind: 'ANSWER',
              claims: [{ text: 'The fixed corpus is grounded.', citations: aliases.slice(0, 16) }],
            },
          }),
        },
      },
    ],
  });
  let maximumOutboundBytes = 0;
  const adapter = new OpenAiCompatibleEvidenceAnswerAdapter({
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    destination: freezeModelDestination('https://models.example.test/v1/chat/completions')!,
    modelId: 'evidence-answer-performance-v1',
    credentialSecret: null,
    inputBudgetTokens: 64 * 1024,
    outputBudgetTokens: 1_000,
    transport: async (_url, init) => {
      maximumOutboundBytes = Math.max(maximumOutboundBytes, Buffer.byteLength(init.body, 'utf8'));
      return new Response(responseBody, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const execute = async () =>
    adapter.answer(
      {
        question: 'What does the fixed evidence corpus establish?',
        retrievalMode: 'L1V1N1R1',
        evidence,
      },
      {
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 5_000,
      },
    );

  for (let warmup = 0; warmup < WARMUPS; warmup += 1) await execute();
  const rssBefore = process.memoryUsage().rss;
  const lag = monitorEventLoopDelay({ resolution: 1 });
  lag.enable();
  const samples: number[] = [];
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (let sample = 0; sample < SAMPLES; sample += 1) {
      const started = performance.now();
      const result = await execute();
      samples.push(performance.now() - started);
      expect(result.output).toMatchObject({ kind: 'ANSWER' });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  } catch (error) {
    if (process.platform === 'win32') lag.disable();
    throw error;
  }
  lag.disable();

  expect(percentile(samples, 0.95)).toBeLessThan(LOCAL_P95_BUDGET_MS);
  expect(percentile(samples, 0.99)).toBeLessThan(LOCAL_P99_BUDGET_MS);
  expect(lag.percentile(99) / 1_000_000).toBeLessThan(EVENT_LOOP_P99_BUDGET_MS);
  expect(process.memoryUsage().rss - rssBefore).toBeLessThan(RSS_BUDGET_BYTES);
  expect(maximumOutboundBytes).toBeLessThan(OUTBOUND_BODY_BUDGET_BYTES);
  expect(Buffer.byteLength(responseBody, 'utf8')).toBeLessThan(RESPONSE_BODY_BUDGET_BYTES);
});
