export class AgentRuntimeStateCorrupt extends Error {
  readonly code = 'AGENT_RUNTIME_STATE_CORRUPT';

  constructor(cause?: unknown) {
    super('The authoritative AgentRuntime state is missing or invalid');
    this.name = 'AgentRuntimeStateCorrupt';
    if (cause !== undefined) this.cause = cause;
  }
}

/** The current connector turn no longer permits this Context commit. */
export class AgentRuntimeCommitRejected extends Error {
  readonly code = 'AGENT_RUNTIME_COMMIT_REJECTED';

  constructor(
    readonly outcome: 'REJECTED' | 'STALE_AGENT_SESSION' | 'POLICY_CHANGED',
    readonly runId: string | null = null,
    readonly exposureId: string | null = null,
  ) {
    super('The Context build no longer belongs to an open connector turn');
    this.name = 'AgentRuntimeCommitRejected';
  }
}

/** Another committer settled this exact Exposure before this transaction. */
export class AgentRuntimeExposureSettlementLost extends Error {
  readonly code = 'AGENT_RUNTIME_EXPOSURE_SETTLEMENT_LOST';

  constructor(
    readonly runId: string,
    readonly exposureId: string,
  ) {
    super('Another transaction already settled this Context Exposure');
    this.name = 'AgentRuntimeExposureSettlementLost';
  }
}

export class AgentRuntimeRunUnknown extends Error {
  readonly code = 'AGENT_RUNTIME_RUN_UNKNOWN';

  constructor(readonly runId: string) {
    super(`No controllable run ${runId}`);
    this.name = 'AgentRuntimeRunUnknown';
  }
}

export class AgentRuntimeRunDeleted extends Error {
  readonly code = 'AGENT_RUNTIME_RUN_DELETED';
  constructor() {
    super('The native Run identity has been deleted');
    this.name = 'AgentRuntimeRunDeleted';
  }
}

export class AgentRuntimeInitialContextIneligible extends Error {
  readonly code = 'AGENT_RUNTIME_INITIAL_CONTEXT_INELIGIBLE';
  constructor() {
    super('This Run was not eligible for initial Context when it began');
    this.name = 'AgentRuntimeInitialContextIneligible';
  }
}

export class AgentRuntimeContextRequestConflict extends Error {
  readonly code = 'AGENT_RUNTIME_CONTEXT_REQUEST_CONFLICT';
  constructor() {
    super('The Context request id was already used with different parameters');
    this.name = 'AgentRuntimeContextRequestConflict';
  }
}

export class AgentRuntimeContextBaseMismatch extends Error {
  readonly code = 'AGENT_RUNTIME_CONTEXT_BASE_MISMATCH';
  constructor() {
    super('The base Exposure is not the latest settled attempt for this Run');
    this.name = 'AgentRuntimeContextBaseMismatch';
  }
}

export class AgentRuntimeContextRequestInFlight extends Error {
  readonly code = 'AGENT_RUNTIME_CONTEXT_REQUEST_IN_FLIGHT';
  constructor() {
    super('A different Context request is already in flight for this Run');
    this.name = 'AgentRuntimeContextRequestInFlight';
  }
}

export class AgentRuntimeContextRefreshLimitReached extends Error {
  readonly code = 'AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_REACHED';
  constructor() {
    super('This Run has consumed its explicit Context refresh budget');
    this.name = 'AgentRuntimeContextRefreshLimitReached';
  }
}
