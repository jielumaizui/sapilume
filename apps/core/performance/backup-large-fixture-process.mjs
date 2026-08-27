import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { openDatabase } from '../dist/composition/database-platform-policy.js';

const PAYLOAD_BYTES = 16 * 1024 * 1024;
const [databasePath, targetText] = process.argv.slice(2);
const targetBytes = Number(targetText);
if (databasePath === undefined || !Number.isSafeInteger(targetBytes) || targetBytes < 1) {
  throw new Error('backup fixture process requires a database path and positive target size');
}

const database = openDatabase(databasePath, 5_000);
try {
  let ordinal = database.get('SELECT count(*) AS count FROM se_content_objects')?.count ?? 0;
  const payload = Buffer.alloc(PAYLOAD_BYTES);
  while (statSync(databasePath).size < targetBytes) {
    ordinal += 1;
    payload.writeBigUInt64BE(BigInt(ordinal), 0);
    const sha256 = createHash('sha256').update(payload).digest('hex');
    database.run(
      `INSERT INTO se_content_objects
         (content_id, sha256, byte_length, payload, created_at_ms, removed_at_ms)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      `scale-content-${ordinal}`,
      sha256,
      payload.byteLength,
      payload,
      ordinal,
    );
    database.checkpointWriteAheadLog();
  }
} finally {
  database.close();
}
