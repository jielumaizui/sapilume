import { z } from 'zod';

export const DIAGNOSTIC_REGISTRY_VERSION = 'P2_06G_DIAGNOSTIC_REGISTRY_V1';
export const DIAGNOSTIC_MODES = ['OFFLINE', 'ONLINE'] as const;
export const DIAGNOSTIC_COSTS = ['SUMMARY', 'FULL'] as const;
export const DIAGNOSTIC_EXECUTION_KINDS = ['SYNC_BOUNDED', 'ASYNC_ABORTABLE', 'ASYNC_OWNER_BOUNDED', 'SQLITE_CHILD'] as const;

export type DiagnosticMode = (typeof DIAGNOSTIC_MODES)[number];
export type DiagnosticCost = (typeof DIAGNOSTIC_COSTS)[number];
export type DiagnosticExecutionKind = (typeof DIAGNOSTIC_EXECUTION_KINDS)[number];

export const DiagnosticStatusSchema = z.enum(['PASS', 'WARN', 'FAIL', 'SKIPPED']);
export type DiagnosticStatus = z.infer<typeof DiagnosticStatusSchema>;

const reasonCode = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Z0-9_]+$/u);
export const DiagnosticResultBaseSchema = z
  .object({
    status: DiagnosticStatusSchema,
    reasonCode,
    recoveryAction: z.enum(['NONE', 'RETRY', 'OPEN_SYSTEM_DIAGNOSTICS', 'CONTACT_SUPPORT']),
  })
  .strict();

export interface DiagnosticCheckResult<Facts extends Record<string, unknown> = Record<string, unknown>> {
  readonly status: DiagnosticStatus;
  readonly reasonCode: string;
  readonly recoveryAction: 'NONE' | 'RETRY' | 'OPEN_SYSTEM_DIAGNOSTICS' | 'CONTACT_SUPPORT';
  readonly facts: Facts;
}

export interface DiagnosticCheckBudget {
  readonly deadlineMs: number;
  readonly maximumFactBytes: number;
  readonly maximumRows: number;
}

export interface DiagnosticCheck<Context = unknown, Facts extends Record<string, unknown> = Record<string, unknown>> {
  readonly checkId: string;
  readonly area: 'INSTALLATION' | 'STORAGE' | 'PROJECTIONS' | 'PORTABLE' | 'RUNTIME' | 'BRIDGE' | 'BUILD';
  readonly mode: DiagnosticMode;
  readonly cost: DiagnosticCost;
  readonly executionKind: DiagnosticExecutionKind;
  readonly budget: DiagnosticCheckBudget;
  readonly resultSchema: z.ZodType<DiagnosticCheckResult<Facts>>;
  readonly run: (context: Context, signal: AbortSignal) => DiagnosticCheckResult<Facts> | Promise<DiagnosticCheckResult<Facts>>;
}

export interface DiagnosticCheckReceipt {
  readonly checkId: string;
  readonly area: DiagnosticCheck['area'];
  readonly status: DiagnosticStatus;
  readonly reasonCode: string;
  readonly recoveryAction: DiagnosticCheckResult['recoveryAction'];
  readonly durationMs: number;
  readonly facts: Readonly<Record<string, unknown>>;
}

export interface DiagnosticRunReceipt {
  readonly schema: 'DIAGNOSTIC_RUN_RECEIPT_V1';
  readonly registryVersion: typeof DIAGNOSTIC_REGISTRY_VERSION;
  readonly mode: DiagnosticMode;
  readonly cost: DiagnosticCost;
  readonly status: 'PASS' | 'WARN' | 'FAIL';
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly checks: readonly DiagnosticCheckReceipt[];
}

export function diagnosticResultSchema<Facts extends z.ZodType<Record<string, unknown>>>(facts: Facts) {
  return z
    .object({
      ...DiagnosticResultBaseSchema.shape,
      facts,
    })
    .strict();
}
