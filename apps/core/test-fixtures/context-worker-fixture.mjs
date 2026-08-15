process.on('message', (request) => {
  const mode = request.terms[0];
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
    trace: {
      evaluatedAtMs: request.evaluatedAtMs,
      cognitionWatermark: 7,
      contextWatermark: 11,
      eligibleCount: 1,
      lexicalCandidateCount: 1,
      vectorCandidateCount: 0,
      vectorState: request.vectorState,
    },
  };
  if (mode === 'stale-first') {
    process.send({ ...response, requestId: 'stale-request' });
    setTimeout(() => process.send(response), 10);
    return;
  }
  process.send(response);
});
