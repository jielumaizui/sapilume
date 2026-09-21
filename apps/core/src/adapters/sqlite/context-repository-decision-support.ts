import type { PreparedContextPack } from '../../modules/context/context-contract.js';
import { ContextStateCorrupt } from '../../modules/context/context.js';
import { DECISION_SUPPORT_RENDERER_VERSION, DECISION_SUPPORT_SELECTOR_VERSION } from '../../modules/context/decision-support-versions.js';
import type { SqliteDatabase } from './database.js';

export function persistDecisionSupportFrame(db: SqliteDatabase, prepared: PreparedContextPack): void {
  const decision = prepared.decisionSupport;
  if (decision === undefined) return;
  const block = decision.block;
  if (
    block !== null &&
    (block.standards.length < 1 ||
      block.standards.length > 2 ||
      block.supportItems.length + block.challengeItems.length > 3 ||
      decision.blockStart === null ||
      decision.blockLength === null ||
      decision.blockLength > Math.floor(prepared.request.outputBudgetChars / 4) ||
      !prepared.renderedContent.slice(decision.blockStart, decision.blockStart + decision.blockLength).startsWith('Sapilume decision support:') ||
      decision.blockStart + decision.blockLength !== prepared.renderedContent.length)
  )
    throw new ContextStateCorrupt();
  const receipt = {
    situation: decision.situation,
    reason: decision.reason,
    shortlistRevisionIds: decision.shortlistRevisionIds,
    selectorVersion: DECISION_SUPPORT_SELECTOR_VERSION,
    rendererVersion: DECISION_SUPPORT_RENDERER_VERSION,
    budgetChars: decision.budgetChars,
    outputBudgetChars: prepared.request.outputBudgetChars,
    maxItems: prepared.request.maxItems,
    p5Revision: decision.p5Revision,
    decisionSupportRevision: decision.decisionSupportRevision,
    standards:
      block?.standards.map(({ cognitionId, revisionId, eligibility, baseMaturity, contested, reviewDue }) => ({
        cognitionId,
        revisionId,
        eligibility,
        baseMaturity,
        contested,
        reviewDue,
      })) ?? [],
    supportItems: block?.supportItems ?? [],
    challengeItems: block?.challengeItems ?? [],
    missingConditions: block?.missingConditions ?? [],
  };
  db.run(
    `INSERT INTO ct_p5_decision_frames (pack_id, receipt_json, block_id, block_start, block_length)
     VALUES (?, ?, ?, ?, ?)`,
    prepared.packId,
    JSON.stringify(receipt),
    block?.blockId ?? null,
    decision.blockStart,
    decision.blockLength,
  );
}
