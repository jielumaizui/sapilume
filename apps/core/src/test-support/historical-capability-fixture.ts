import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { capabilityDigest, HistoricalCapabilityRevisionSchema } from '../modules/evolution/capability-revision.js';
import { canonicalJson } from '../support/canonical-json.js';

/** Constructs a synthetic pre-guard body from this test's generated fixture.
 * No production migration rewrites immutable bodies. FK enforcement and immutable triggers stay enabled. */
export function seedGuardlessHistoricalCapability(db: SqliteDatabase, candidateId: string) {
  const row = db.get<{ manifest_json: string }>('SELECT manifest_json FROM ev_capability_bodies WHERE candidate_id=?', candidateId);
  if (row === undefined) throw new Error('HISTORICAL_CAPABILITY_FIXTURE_MISSING');
  const parsed = HistoricalCapabilityRevisionSchema.parse(JSON.parse(row.manifest_json));
  const { guard: _guard, ...applicability } = parsed.specification.applicability;
  const revision = HistoricalCapabilityRevisionSchema.parse({ ...parsed, specification: { ...parsed.specification, applicability } });
  const manifest = canonicalJson(revision),
    digest = capabilityDigest(revision);
  db.transaction(() => {
    db.run('PRAGMA defer_foreign_keys = ON');
    db.run('DELETE FROM ev_capability_bodies WHERE candidate_id=?', candidateId);
    db.run(
      `INSERT INTO ev_capability_bodies
      (candidate_id,capability_id,revision_id,parent_revision_id,role,manifest_json,manifest_digest,content_state,created_at_ms)
      VALUES(?,?,?,?,?,?,?,'AVAILABLE',?)`,
      candidateId,
      revision.capabilityId,
      revision.revisionId,
      revision.parentRevisionId,
      revision.role,
      manifest,
      digest,
      revision.createdAtMs,
    );
    db.run('UPDATE ev_candidates SET payload_digest=? WHERE candidate_id=?', digest, candidateId);
    db.run('UPDATE ac_executions SET method_digest=? WHERE capability_revision_id=?', digest, revision.revisionId);
  });
  return { revision, manifest, digest };
}
