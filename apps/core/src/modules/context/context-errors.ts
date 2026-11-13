export class ContextCommitRejected extends Error {
  readonly code = 'CONTEXT_COMMIT_REJECTED';
  constructor() {
    super('The Context selection is no longer eligible to commit');
    this.name = 'ContextCommitRejected';
  }
}

export class ContextStateCorrupt extends Error {
  readonly code = 'CONTEXT_STATE_CORRUPT';
  constructor() {
    super('The Context owner state is missing or invalid');
    this.name = 'ContextStateCorrupt';
  }
}

/** Cooperative Context deadline crossed before a Pack could be committed. */
export class ContextDeadlineExceeded extends Error {
  readonly code = 'CONTEXT_DEADLINE_EXCEEDED';

  constructor() {
    super('The Context build exceeded its absolute deadline');
    this.name = 'ContextDeadlineExceeded';
  }
}

export class ContextIndexStale extends Error {
  readonly code = 'CONTEXT_INDEX_STALE';
  constructor() {
    super('The Context index is behind the Cognition owner watermark');
    this.name = 'ContextIndexStale';
  }
}

export class ContextSelectionRejected extends Error {
  readonly code = 'CONTEXT_SELECTION_REJECTED';
  constructor() {
    super('The receiving Agent no longer has an exact Context delivery grant');
    this.name = 'ContextSelectionRejected';
  }
}

export class ContextSelectionUnavailable extends Error {
  readonly code = 'CONTEXT_SELECTION_UNAVAILABLE';
  constructor(cause?: unknown) {
    super('The Context child-process selector is unavailable', { cause });
    this.name = 'ContextSelectionUnavailable';
  }
}
