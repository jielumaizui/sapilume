import { type ApplicabilityGuardFact, decodeGuardReceipt } from '../../modules/action/applicability-guard-receipt.js';
import { PURE_COMPUTATION_RUNTIME_VERSION } from '../../modules/action/pure-computation.js';
import { CAPABILITY_SELECTOR_VERSION } from '../../modules/evolution/capability-evaluation-protocol.js';
import type { SqliteDatabase } from './database.js';

/** Project only actual settled receipts for this execution, root revision, exact cut and current executable versions. */
export function readCurrentActionGuardFacts(
  db: SqliteDatabase,
  input: {
    executionId: string;
    rootRevisionDigest: string;
    inputCutDigest: string;
    currentCutDigest: string;
    runtimeFingerprint: string;
  },
): readonly ApplicabilityGuardFact[] {
  const rows = db.all<{ guard_receipt_json: string }>(
    `SELECT guard_receipt_json FROM ac_execution_steps WHERE execution_id=? AND guard_receipt_json IS NOT NULL
      AND guard_reservation_token IS NULL ORDER BY updated_at_ms DESC,node_id DESC,attempt_no DESC LIMIT 313`,
    input.executionId,
  );
  if (rows.length > 312) throw new Error('ACTION_GUARD_STEP_LIMIT');
  const facts = new Map<string, ApplicabilityGuardFact>();
  for (const row of rows)
    for (const { check, result } of decodeGuardReceipt(row.guard_receipt_json).scopes) {
      if (
        result === null ||
        check.executionId !== input.executionId ||
        check.rootRevisionDigest !== input.rootRevisionDigest ||
        check.inputCutDigest !== input.inputCutDigest ||
        check.currentCutDigest !== input.currentCutDigest ||
        check.selectorVersion !== CAPABILITY_SELECTOR_VERSION ||
        check.runtimeVersion !== PURE_COMPUTATION_RUNTIME_VERSION ||
        check.runtimeFingerprint !== input.runtimeFingerprint ||
        facts.has(check.key)
      )
        continue;
      facts.set(check.key, {
        executionId: check.executionId,
        rootCandidateRevisionDigest: check.rootRevisionDigest,
        currentCutDigest: check.currentCutDigest,
        scopeRevisionDigest: check.revisionDigest,
        key: check.key,
        verdict: result.verdict,
      });
      // The most recent real step contains at most its root and current child results. A failed child rejects only that root binding.
      if (facts.size === 2) return [...facts.values()];
    }
  return [...facts.values()];
}
