import { ContextStateCorrupt } from '../../modules/context/context-errors.js';
import type { SqliteDatabase } from './database.js';

export function countPacksForRun(db: SqliteDatabase, runId: string): number {
  return db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs WHERE run_id = ?', runId)?.count ?? 0;
}

export function deletePacksForRunBatch(db: SqliteDatabase, runId: string, limit: number): { readonly deleted: number; readonly complete: boolean } {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 3) throw new ContextStateCorrupt();
  return db.transaction(() => {
    db.run('DELETE FROM ct_p5_decision_pack_bindings WHERE run_id = ? AND pack_id NOT IN (SELECT pack_id FROM ct_context_packs)', runId);
    db.run(
      `DELETE FROM ct_p5_decision_pack_bindings WHERE pack_id IN (
         SELECT pack_id FROM ct_context_packs WHERE run_id = ? ORDER BY pack_id LIMIT ?
       )`,
      runId,
      limit,
    );
    const deleted = db.run(
      `DELETE FROM ct_context_packs WHERE pack_id IN (
         SELECT pack_id FROM ct_context_packs WHERE run_id = ? ORDER BY pack_id LIMIT ?
       )`,
      runId,
      limit,
    ).changes;
    return { deleted, complete: countPacksForRun(db, runId) === 0 };
  });
}
