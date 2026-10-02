import { buildTaskQuery } from './task-query.js';
import { createHash, randomUUID } from 'node:crypto';
import type { ContextDependencies, WorkshopContextRequest, WorkshopContextPack } from './context-contract.js';
import { CONTEXT_RENDERER_VERSION } from './context-contract.js';
import { ContextCommitRejected } from './context-errors.js';
import { extractRetrievalTerms, RETRIEVAL_TERMS_VERSION } from './retrieval-terms.js';
import { renderContextSelection } from './context-selection-renderer.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';

export async function prepareWorkshopContext(
  dependencies: ContextDependencies,
  request: WorkshopContextRequest,
  guards: {
    readonly assertBeforeDeadline: (deadlineMs: number) => void;
    readonly evidenceStillCurrent: (items: WorkshopContextPack['items']) => boolean;
  },
): Promise<WorkshopContextPack> {
  guards.assertBeforeDeadline(request.deadlineMs);
  if (request.signal.aborted || request.maxItems < 1 || request.maxItems > 20 || request.outputBudgetChars < 256 || request.outputBudgetChars > 2200)
    throw new ContextCommitRejected();
  const taskQuery = buildTaskQuery(request.taskText);
  const query = taskQuery.text;
  const terms = extractRetrievalTerms(query);
  const evaluatedAtMs = dependencies.nowMs();
  const selection = await dependencies.selector.selectWorkshop({
    userId: request.userId,
    executionId: request.executionId,
    inputCutDigest: request.inputCutDigest,
    permissionId: request.permissionId,
    permissionGeneration: request.permissionGeneration,
    queryText: query,
    terms,
    evaluatedAtMs,
    limit: 40,
    deadlineMs: request.deadlineMs,
    signal: request.signal,
  });
  const allowed = new Set(request.inputEvidenceSpanIds);
  const packaged = dependencies.evidencePackager.package(selection.candidateRefs);
  if (packaged.some(({ evidenceSpans }) => evidenceSpans.some(({ evidenceSpanId }) => !allowed.has(evidenceSpanId)))) {
    throw new ContextCommitRejected();
  }
  const rendered = renderContextSelection({
    packaged,
    hasTaskTerms: terms.length > 0,
    asOfMs: evaluatedAtMs,
    maxItems: request.maxItems,
    maxChars: request.outputBudgetChars,
    optionalBudgetPercent: 100,
    checkDeadline: () => guards.assertBeforeDeadline(request.deadlineMs),
  });
  const prepared: WorkshopContextPack = {
    packId: randomUUID(),
    packIdentity: randomUUID(),
    requestIdentity: createHash('sha256')
      .update(
        canonicalJsonScj1({
          consumer: 'WORKSHOP_ANALYSIS',
          executionId: request.executionId,
          inputCutDigest: request.inputCutDigest,
          cognitionWatermark: selection.cognitionWatermark,
          contextWatermark: selection.contextWatermark,
        }),
      )
      .digest('hex'),
    request,
    evaluatedAtMs,
    cognitionWatermark: selection.cognitionWatermark,
    contextWatermark: selection.contextWatermark,
    retrievalTrace: selection.retrievalTrace,
    evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'NO_EVIDENCE' },
    rendererVersion: CONTEXT_RENDERER_VERSION,
    items: rendered.items,
    decisions: rendered.decisions,
    renderedContent: rendered.evidenceList,
    truncated: rendered.truncated,
    queryBinding: {
      kind: 'WORKSHOP_EXACT_SOURCE',
      commandId: request.commandId,
      problemId: request.problemId,
      executionId: request.executionId,
      sourceRevisionId: request.goalSourceRevisionId,
      evidenceSpanId: request.goalEvidenceSpanId,
      inputCutDigest: request.inputCutDigest,
      queryTruncated: taskQuery.truncated,
      termsVersion: RETRIEVAL_TERMS_VERSION,
    },
  };
  return dependencies.repository.transact(() => {
    guards.assertBeforeDeadline(request.deadlineMs);
    if (request.signal.aborted || !guards.evidenceStillCurrent(prepared.items)) throw new ContextCommitRejected();
    dependencies.repository.persistWorkshop(prepared, dependencies.retentionDays());
    return prepared;
  });
}
