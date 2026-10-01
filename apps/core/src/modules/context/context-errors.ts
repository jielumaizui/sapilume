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
