export const PURE_COMPUTATION_RUNTIME_VERSION = 'QUICKJS_JSON_PURE_V2';
export interface PureComputationMeasurements {
  readonly sampleIntervalMs: number;
  readonly samples: number;
  readonly peakRssBytes: number;
  readonly terminationLatencyMs: number | null;
}
export type PureComputationFailure =
  | 'INVALID_INPUT'
  | 'INVALID_PROGRAM'
  | 'INVALID_OUTPUT'
  | 'PROGRAM_ERROR'
  | 'OUT_OF_MEMORY'
  | 'STACK_OVERFLOW'
  | 'DEADLINE'
  | 'CHILD_FAILED'
  | 'IPC_FAILED'
  | 'RESOURCE_LIMIT'
  | 'RESOURCE_OBSERVATION_FAILED'
  | 'TERMINATION_UNCONFIRMED'
  | 'CANCELLED'
  | 'RUNTIME_BUSY'
  | 'PLATFORM_UNAVAILABLE';
export type PureJsonExecutionResult =
  | Readonly<{
      status: 'COMPLETED';
      outputJson: string;
      elapsedMs: number;
      resources: PureComputationMeasurements;
    }>
  | Readonly<{ status: 'FAILED'; code: PureComputationFailure; elapsedMs: number; resources?: PureComputationMeasurements }>;
export type PureComputationPurpose = 'COMPUTE' | 'GUARD';
export interface PureJsonExecutionInput {
  readonly purpose: PureComputationPurpose;
  readonly executionId: string;
  readonly sourceUtf8: string;
  readonly inputJson: string;
  readonly referenceTime: number;
  readonly seed: number;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}
export interface PureComputationPort {
  /** Synchronous recovery only, under the same exclusion inherited by every child. */
  withIdleChildFence(operation: () => void): boolean;
  execute(input: PureJsonExecutionInput): Promise<PureJsonExecutionResult>;
  quiesce(): Promise<void>;
}
