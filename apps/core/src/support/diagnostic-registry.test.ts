import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { diagnosticResultSchema, type DiagnosticCheck } from './diagnostic-check.js';
import { DiagnosticRegistry } from './diagnostic-registry.js';

const resultSchema = diagnosticResultSchema(z.object({ count: z.number().int().nonnegative() }).strict());
const check = (checkId: string): DiagnosticCheck => ({
  checkId,
  area: 'STORAGE',
  mode: 'ONLINE',
  cost: 'SUMMARY',
  executionKind: 'SYNC_BOUNDED',
  budget: { deadlineMs: 1_000, maximumFactBytes: 1_024, maximumRows: 1 },
  resultSchema,
  run: () => ({ status: 'PASS', reasonCode: 'OK', recoveryAction: 'NONE', facts: { count: 1 } }),
});

describe('build-time diagnostic registry', () => {
  it('rejects duplicate ids, unbounded budgets, runtime extension and auto-fix callbacks', () => {
    expect(() => new DiagnosticRegistry([check('ONE'), check('ONE')])).toThrow('DIAGNOSTIC_REGISTRY_DUPLICATE_CHECK_ID');
    expect(() => new DiagnosticRegistry([{ ...check('ONE'), budget: { ...check('ONE').budget, deadlineMs: 0 } }])).toThrow(
      'DIAGNOSTIC_REGISTRY_INVALID_DEADLINE',
    );
    expect(() => new DiagnosticRegistry([{ ...check('ONE'), autoFix: () => undefined } as DiagnosticCheck])).toThrow('DIAGNOSTIC_REGISTRY_CHECK_KEYS_INVALID');
    expect(() => new DiagnosticRegistry([{ ...check('ONE'), mode: 'RUNTIME_DISCOVERY' } as unknown as DiagnosticCheck])).toThrow(
      'DIAGNOSTIC_REGISTRY_MODE_INVALID',
    );
    const registry = new DiagnosticRegistry([check('ONE')]);
    expect(registry).not.toHaveProperty('register');
    expect(Object.isFrozen(registry.checks)).toBe(true);
  });

  it('validates each allowlisted result and its serialized byte budget', () => {
    const registry = new DiagnosticRegistry([check('ONE')]);
    expect(
      registry.validateResult(registry.checks[0]!, {
        status: 'PASS',
        reasonCode: 'OK',
        recoveryAction: 'NONE',
        facts: { count: 2 },
      }),
    ).toMatchObject({ facts: { count: 2 } });
    expect(() =>
      registry.validateResult(registry.checks[0]!, {
        status: 'PASS',
        reasonCode: 'OK',
        recoveryAction: 'NONE',
        facts: { count: 2, secret: 'x' },
      }),
    ).toThrow();
    expect(() =>
      registry.validateResult(registry.checks[0]!, {
        status: 'PASS',
        reasonCode: 'OK',
        recoveryAction: 'NONE',
        facts: { count: 2 },
        secret: 'x',
      }),
    ).toThrow();
  });
});
