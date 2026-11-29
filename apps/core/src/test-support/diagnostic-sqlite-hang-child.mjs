import { lstatSync, realpathSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { openDiagnosticReadonlyDatabase } from '../../dist/adapters/sqlite/diagnostic-readonly-database.js';
import { verifyRootIdentityV1 } from '../../dist/composition/root-identity-v1.js';
import { parseCanonicalJsonScj1 } from '../../dist/support/canonical-json.js';
import { DiagnosticSqliteCheckRequestSchema } from '../../dist/support/diagnostic-sqlite-contract.js';

const MAX_REQUEST_BYTES = 64 * 1024;
const HangPointSchema = z.enum(['NATIVE_CALL', 'BEFORE_OUTPUT', 'AFTER_OUTPUT']);

async function readRequest() {
  const chunks = [];
  let bytes = 0;
  for await (const value of process.stdin) {
    const chunk = Buffer.from(value);
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) throw new Error('TEST_REQUEST_OVERSIZE');
    chunks.push(chunk);
  }
  const value = parseCanonicalJsonScj1(Buffer.concat(chunks), Error, { maximumBytes: MAX_REQUEST_BYTES });
  if (value === null || typeof value !== 'object' || !['QUICK_CHECK', 'TEST_NATIVE_HANG'].includes(value.checkId)) {
    throw new Error('TEST_REQUEST_INVALID');
  }
  return DiagnosticSqliteCheckRequestSchema.parse(value.checkId === 'TEST_NATIVE_HANG' ? { ...value, checkId: 'QUICK_CHECK' } : value);
}

const request = await readRequest();
const point = HangPointSchema.parse(process.env['SAPILUME_DIAGNOSTIC_TEST_HANG_POINT'] ?? 'BEFORE_OUTPUT');
verifyRootIdentityV1(request.dataRoot, request.dataRootIdentity, Error);
const dataRoot = realpathSync.native(request.dataRoot);
if (dataRoot !== request.dataRoot) throw new Error('TEST_DATA_ROOT_INVALID');
const databasePath = join(dataRoot, request.databaseRelative);
const file = lstatSync(databasePath);
if (!file.isFile() || file.isSymbolicLink() || realpathSync.native(databasePath) !== databasePath) {
  throw new Error('TEST_DATABASE_INVALID');
}
const markReached = () => {
  const temporary = process.env['TMP'];
  if (!temporary) throw new Error('TEST_TEMP_ROOT_MISSING');
  const marker = join(temporary, `diagnostic-hang-${point}.json`);
  writeFileSync(`${marker}.pending`, JSON.stringify({ point, pid: process.pid }), { flag: 'wx', mode: 0o600 });
  renameSync(`${marker}.pending`, marker);
};
if (point === 'NATIVE_CALL') {
  const db = openDiagnosticReadonlyDatabase(databasePath, 5_000);
  markReached();
  db.get(`WITH RECURSIVE endless(value) AS (
    VALUES(1) UNION ALL SELECT value + 1 FROM endless
  ) SELECT sum(value) FROM endless`);
  db.close();
  throw new Error('TEST_NATIVE_HANG_RETURNED');
}
if (point === 'AFTER_OUTPUT') writeSync(1, '{}');
markReached();
await new Promise(() => {
  setInterval(() => undefined, 1_000);
});
