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
export interface PureJsonExecutionInput {
  readonly executionId: string;
  readonly sourceUtf8: string;
  readonly inputJson: string;
  readonly referenceTime: number;
  readonly seed: number;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}
export interface PureComputationPort {
  execute(input: PureJsonExecutionInput): Promise<PureJsonExecutionResult>;
  quiesce(): Promise<void>;
}
