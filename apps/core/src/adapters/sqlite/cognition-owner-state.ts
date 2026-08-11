import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type { SqliteDatabase } from './database.js';

export function cognitionContextWatermark(db: SqliteDatabase): number {
  const row = db.get<{ context_watermark: number }>(
    'SELECT context_watermark FROM cg_owner_state WHERE owner_id = 1',
  );
  if (row === undefined) throw new CognitionStateCorrupt();
  return row.context_watermark;
}

export function advanceCognitionContextWatermark(db: SqliteDatabase): number {
  if (db.run(
    'UPDATE cg_owner_state SET context_watermark = context_watermark + 1 WHERE owner_id = 1',
  ).changes !== 1) throw new CognitionStateCorrupt();
  return cognitionContextWatermark(db);
}
