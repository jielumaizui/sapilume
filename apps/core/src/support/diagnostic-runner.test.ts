import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { diagnosticResultSchema, type DiagnosticCheck } from './diagnostic-check.js';
import { DiagnosticRegistry } from './diagnostic-registry.js';
import { runDiagnosticChecks } from './diagnostic-runner.js';

const schema = diagnosticResultSchema(z.object({ value: z.number().int().nonnegative() }).strict());
function check(input: Partial<DiagnosticCheck> & Pick<DiagnosticCheck, 'checkId' | 'run'>): DiagnosticCheck {
  return {
    area: 'RUNTIME',
    mode: 'ONLINE',
    cost: 'FULL',
    executionKind: 'SYNC_BOUNDED',
    budget: { deadlineMs: 50, maximumFactBytes: 1_024, maximumRows: 1 },
    resultSchema: schema,
    ...input,
  } as DiagnosticCheck;
}

describe('diagnostic runner', () => {
  it('isolates a failed check and continues the frozen sequence', async () => {
    const receipt = await runDiagnosticChecks({
      registry: new DiagnosticRegistry([
        check({
          checkId: 'BROKEN',
          run: () => {
            throw new Error('BROKEN_OWNER');
          },
        }),
        check({
          checkId: 'UNCONFIRMED',
          run: () => {
            throw new Error('TERMINATION_UNCONFIRMED');
          },
        }),
        check({
          checkId: 'HEALTHY',
          run: () => ({ status: 'PASS', reasonCode: 'OK', recoveryAction: 'NONE', facts: { value: 1 } }),
        }),
      ]),
      context: {},
      mode: 'ONLINE',
      cost: 'FULL',
    });
    expect(receipt.status).toBe('FAIL');
    expect(receipt.checks.map((item) => [item.checkId, item.reasonCode])).toEqual([
      ['BROKEN', 'BROKEN_OWNER'],
      ['UNCONFIRMED', 'TERMINATION_UNCONFIRMED'],
      ['HEALTHY', 'OK'],
    ]);
  });

  it('aborts only a declared async-abortable check at its hard deadline', async () => {
    const receipt = await runDiagnosticChecks({
      registry: new DiagnosticRegistry([
        check({
          checkId: 'ABORTABLE',
          executionKind: 'ASYNC_ABORTABLE',
          run: (_context, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true });
            }),
        }),
      ]),
      context: {},
      mode: 'ONLINE',
      cost: 'FULL',
    });
    expect(receipt.checks[0]).toMatchObject({ status: 'FAIL', reasonCode: 'CHECK_TIMEOUT' });

    const ignoresSignal = await runDiagnosticChecks({
      registry: new DiagnosticRegistry([check({ checkId: 'IGNORES_SIGNAL', executionKind: 'ASYNC_ABORTABLE', run: () => new Promise(() => undefined) })]),
      context: {},
      mode: 'ONLINE',
      cost: 'FULL',
    });
    expect(ignoresSignal.checks[0]).toMatchObject({ status: 'FAIL', reasonCode: 'CHECK_TIMEOUT' });
  });
});
