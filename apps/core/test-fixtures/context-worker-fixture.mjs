process.on('message', (request) => {
  const mode = request.terms.find((term) => ['crash', 'slow', 'malformed', 'oversize', 'used-without-receipt', 'stale-first'].includes(term));
  if (mode === 'crash') process.exit(42);
  if (mode === 'slow') {
    const stopAt = performance.now() + 10_000;
    while (performance.now() < stopAt) {
      // Deliberately occupy the child event loop so only process termination can stop it.
    }
    return;
  }
  if (mode === 'malformed') {
    process.send({ kind: 'RESULT', requestId: request.requestId, outcome: 'READY' });
    return;
  }
  if (mode === 'oversize') {
    process.send({ padding: 'x'.repeat(140 * 1024) });
    return;
  }

  const response = {
    kind: 'RESULT',
    requestId: request.requestId,
    generation: request.generation,
    outcome: 'READY',
    candidateRefs: [{ revisionId: 'revision-1', cognitionId: 'cognition-1' }],
    protectedCount: 0,
    trace: {
      evaluatedAtMs: request.evaluatedAtMs,
      cognitionWatermark: 7,
      contextWatermark: 11,
      eligibilityDigest: '0'.repeat(64),
      deletionGeneration: 0,
      eligibleCount: 1,
      rejectionCounts: {
        DELIVERY_DENIED: 0,
        INFLUENCE_NOT_RETRIEVAL: 0,
        NOT_YET_EFFECTIVE: 0,
        TEMPORALLY_EXPIRED: 0,
      },
      lexicalCandidateCount: 1,
      lexicalState: 'USED',
      vectorCandidateCount: 0,
      vectorState: request.vectorState,
      vectorReceipt: null,
      relationCandidateCount: 0,
      relationState: 'NOT_USED_NO_MATCHES',
    },
  };
  if (mode === 'used-without-receipt') {
    response.trace.vectorState = 'USED';
  }
  if (mode === 'stale-first') {
    process.send({ ...response, requestId: 'stale-request' });
    setTimeout(() => process.send(response), 10);
    return;
  }
  process.send(response);
});
