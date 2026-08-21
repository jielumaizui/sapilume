import { canonicalJsonScj1 } from './canonical-json.js';
import {
  DIAGNOSTIC_COSTS,
  DIAGNOSTIC_EXECUTION_KINDS,
  DIAGNOSTIC_MODES,
  type DiagnosticCheck,
  type DiagnosticCost,
  type DiagnosticMode,
} from './diagnostic-check.js';

const CHECK_ID = /^[A-Z][A-Z0-9_]{0,127}$/u;
const EXACT_KEYS = ['area', 'budget', 'checkId', 'cost', 'executionKind', 'mode', 'resultSchema', 'run'].sort().join(',');
const AREAS = new Set<DiagnosticCheck['area']>(['INSTALLATION', 'STORAGE', 'PROJECTIONS', 'PORTABLE', 'RUNTIME', 'BRIDGE', 'BUILD']);

function boundedInteger(value: number, minimum: number, maximum: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`DIAGNOSTIC_REGISTRY_INVALID_${name}`);
  }
}

/** The sole build-time diagnostics extension point. It is immutable after construction. */
export class DiagnosticRegistry<Context = unknown> {
  readonly checks: readonly DiagnosticCheck<Context>[];

  constructor(checks: readonly DiagnosticCheck<Context>[]) {
    if (checks.length < 1 || checks.length > 256) throw new Error('DIAGNOSTIC_REGISTRY_SIZE_INVALID');
    const ids = new Set<string>();
    for (const check of checks) {
      if (
        Object.keys(check as object)
          .sort()
          .join(',') !== EXACT_KEYS
      ) {
        throw new Error('DIAGNOSTIC_REGISTRY_CHECK_KEYS_INVALID');
      }
      if (!CHECK_ID.test(check.checkId)) throw new Error('DIAGNOSTIC_REGISTRY_CHECK_ID_INVALID');
      if (!AREAS.has(check.area)) throw new Error('DIAGNOSTIC_REGISTRY_AREA_INVALID');
      if (!DIAGNOSTIC_MODES.includes(check.mode)) throw new Error('DIAGNOSTIC_REGISTRY_MODE_INVALID');
      if (!DIAGNOSTIC_COSTS.includes(check.cost)) throw new Error('DIAGNOSTIC_REGISTRY_COST_INVALID');
      if (!DIAGNOSTIC_EXECUTION_KINDS.includes(check.executionKind)) throw new Error('DIAGNOSTIC_REGISTRY_EXECUTION_KIND_INVALID');
      if (ids.has(check.checkId)) throw new Error('DIAGNOSTIC_REGISTRY_DUPLICATE_CHECK_ID');
      ids.add(check.checkId);
      boundedInteger(check.budget.deadlineMs, 1, 300_000, 'DEADLINE');
      boundedInteger(check.budget.maximumFactBytes, 2, 256 * 1024, 'FACT_BYTES');
      boundedInteger(check.budget.maximumRows, 1, 10_000, 'ROWS');
      if (Object.keys(check.budget).sort().join(',') !== 'deadlineMs,maximumFactBytes,maximumRows') {
        throw new Error('DIAGNOSTIC_REGISTRY_BUDGET_KEYS_INVALID');
      }
    }
    this.checks = Object.freeze([...checks]);
  }

  select(mode: DiagnosticMode, cost: DiagnosticCost): readonly DiagnosticCheck<Context>[] {
    return this.checks.filter((check) => check.mode === mode && (cost === 'FULL' || check.cost === 'SUMMARY'));
  }

  validateResult(check: DiagnosticCheck<Context>, value: unknown): Readonly<Record<string, unknown>> {
    const parsed = check.resultSchema.parse(value);
    const bytes = Buffer.byteLength(
      canonicalJsonScj1(parsed, (detail) => new Error(detail)),
      'utf8',
    );
    if (bytes > check.budget.maximumFactBytes) throw new Error('DIAGNOSTIC_RESULT_FACTS_OVERSIZE');
    return Object.freeze(parsed);
  }
}
