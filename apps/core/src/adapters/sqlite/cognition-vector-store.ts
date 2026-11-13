import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';

export type VectorGenerationStatus = 'BUILDING' | 'ACTIVE' | 'FAILED' | 'RETIRED';

export interface VectorGenerationRecord {
  readonly generationId: string;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly destinationFingerprint: string;
  readonly capabilityFingerprint: string;
  readonly modelId: string;
  readonly dimension: number;
  readonly normalization: 'L2';
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly deletionGeneration: number;
  readonly cognitionWatermark: number;
  readonly currentHeadDigest: string;
  readonly expectedItemCount: number;
  readonly status: VectorGenerationStatus;
  readonly lastErrorCode: string | null;
  readonly createdAtMs: number;
  readonly activatedAtMs: number | null;
}

export interface VectorItemClaim {
  readonly generationId: string;
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly claimToken: string;
  readonly leaseUntilMs: number;
  readonly attemptCount: number;
}

interface GenerationRow {
  generation_id: string;
  profile_id: string;
  profile_generation: number;
  destination_fingerprint: string;
  capability_fingerprint: string;
  model_id: string;
  dimension: number;
  normalization: string;
  permission_id: string;
  permission_generation: number;
  deletion_generation: number;
  cognition_watermark: number;
  current_head_digest: string;
  expected_item_count: number;
  status: string;
  last_error_code: string | null;
  created_at_ms: number;
  activated_at_ms: number | null;
}

const GENERATION_SELECT = `SELECT generation_id, profile_id, profile_generation,
       destination_fingerprint, capability_fingerprint, model_id, dimension,
       normalization, permission_id, permission_generation, deletion_generation,
       cognition_watermark, current_head_digest, expected_item_count, status,
       last_error_code, created_at_ms, activated_at_ms
  FROM app_cognition_vector_generations`;

export class CognitionVectorStoreCorrupt extends Error {
  readonly code = 'COGNITION_VECTOR_STORE_CORRUPT';
}

export class CognitionVectorQueryCapacityExceeded extends Error {
  readonly code = 'COGNITION_VECTOR_QUERY_CAPACITY_EXCEEDED';
}

/** SQLite mechanics for the rebuildable vector generation; no owner decisions live here. */
export class SqliteCognitionVectorStore {
  constructor(private readonly db: SqliteDatabase) {}

  startGeneration(
    input: Omit<VectorGenerationRecord, 'generationId' | 'status' | 'lastErrorCode' | 'createdAtMs' | 'activatedAtMs'> & {
      readonly generationId?: string;
      readonly items: readonly { readonly cognitionId: string; readonly revisionId: string }[];
      readonly createdAtMs: number;
    },
  ): VectorGenerationRecord {
    const generationId = input.generationId ?? randomUUID();
    return this.db.transaction(() => {
      if (this.db.get(`${GENERATION_SELECT} WHERE status = 'BUILDING'`) !== undefined) {
        throw new CognitionVectorStoreCorrupt('a vector rebuild is already active');
      }
      const inserted = this.db.run(
        `INSERT INTO app_cognition_vector_generations (
           generation_id, profile_id, profile_generation, destination_fingerprint,
           capability_fingerprint, model_id, dimension, normalization, permission_id,
           permission_generation, deletion_generation, cognition_watermark,
           current_head_digest, expected_item_count, status, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'L2', ?, ?, ?, ?, ?, ?, 'BUILDING', ?)`,
        generationId,
        input.profileId,
        input.profileGeneration,
        input.destinationFingerprint,
        input.capabilityFingerprint,
        input.modelId,
        input.dimension,
        input.permissionId,
        input.permissionGeneration,
        input.deletionGeneration,
        input.cognitionWatermark,
        input.currentHeadDigest,
        input.items.length,
        input.createdAtMs,
      ).changes;
      const itemChanges = this.db.runMany(
        `INSERT INTO app_cognition_vector_items (
           generation_id, ordinal, cognition_id, revision_id, status, due_at_ms
         ) VALUES (?, ?, ?, ?, 'PENDING', ?)`,
        input.items.map((item, ordinal) => [generationId, ordinal, item.cognitionId, item.revisionId, input.createdAtMs]),
      );
      if (inserted !== 1 || itemChanges !== input.items.length) {
        throw new CognitionVectorStoreCorrupt('vector generation insert was incomplete');
      }
      return this.requireGeneration(generationId);
    });
  }

  generation(generationId: string): VectorGenerationRecord | null {
    const row = this.db.get<GenerationRow>(`${GENERATION_SELECT} WHERE generation_id = ?`, generationId);
    return row === undefined ? null : this.toGeneration(row);
  }

  buildingGeneration(): VectorGenerationRecord | null {
    const row = this.db.get<GenerationRow>(`${GENERATION_SELECT} WHERE status = 'BUILDING'`);
    return row === undefined ? null : this.toGeneration(row);
  }

  activeGeneration(): VectorGenerationRecord | null {
    const row = this.db.get<GenerationRow>(`${GENERATION_SELECT} WHERE status = 'ACTIVE'`);
    return row === undefined ? null : this.toGeneration(row);
  }

  latestFailedGeneration(): VectorGenerationRecord | null {
    const row = this.db.get<GenerationRow>(
      `${GENERATION_SELECT} WHERE status = 'FAILED'
       ORDER BY created_at_ms DESC, generation_id DESC LIMIT 1`,
    );
    return row === undefined ? null : this.toGeneration(row);
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): VectorItemClaim[] {
    const due = this.db.all<{ generation_id: string; revision_id: string }>(
      `SELECT item.generation_id, item.revision_id
       FROM app_cognition_vector_items AS item
       JOIN app_cognition_vector_generations AS generation
         ON generation.generation_id = item.generation_id
       WHERE generation.status = 'BUILDING'
         AND item.status = 'PENDING' AND item.due_at_ms <= ?
       ORDER BY item.ordinal LIMIT ?`,
      nowMs,
      limit,
    );
    return due.flatMap(({ generation_id: generationId, revision_id: revisionId }) => {
      const claimToken = randomUUID();
      const leaseUntilMs = nowMs + leaseMs;
      const changed = this.db.run(
        `UPDATE app_cognition_vector_items
         SET status = 'CLAIMED', claim_token = ?, lease_until_ms = ?
         WHERE generation_id = ? AND revision_id = ? AND status = 'PENDING' AND due_at_ms <= ?`,
        claimToken,
        leaseUntilMs,
        generationId,
        revisionId,
        nowMs,
      ).changes;
      return changed === 1 ? [this.requireClaim(generationId, revisionId)] : [];
    });
  }

  claimedItem(generationId: string, revisionId: string): VectorItemClaim | null {
    const row = this.db.get<{
      cognition_id: string;
      claim_token: string | null;
      lease_until_ms: number | null;
      attempt_count: number;
      status: string;
    }>(
      `SELECT cognition_id, claim_token, lease_until_ms, attempt_count, status
       FROM app_cognition_vector_items WHERE generation_id = ? AND revision_id = ?`,
      generationId,
      revisionId,
    );
    if (row === undefined || row.status !== 'CLAIMED') return null;
    if (row.claim_token === null || row.lease_until_ms === null) throw new CognitionVectorStoreCorrupt();
    return {
      generationId,
      revisionId,
      cognitionId: row.cognition_id,
      claimToken: row.claim_token,
      leaseUntilMs: row.lease_until_ms,
      attemptCount: row.attempt_count,
    };
  }

  renewClaim(claim: VectorItemClaim, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE app_cognition_vector_items SET lease_until_ms = ?
       WHERE generation_id = ? AND revision_id = ? AND status = 'CLAIMED' AND claim_token = ?`,
        leaseUntilMs,
        claim.generationId,
        claim.revisionId,
        claim.claimToken,
      ).changes === 1
    );
  }

  completeClaim(claim: VectorItemClaim, vector: Float32Array, completedAtMs: number, activate: boolean): void {
    const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
    this.db.transaction(() => {
      if (
        this.db.run(
          `UPDATE app_cognition_vector_items
         SET status = 'COMPLETED', vector = ?, completed_at_ms = ?,
             claim_token = NULL, lease_until_ms = NULL, last_error_code = NULL
         WHERE generation_id = ? AND revision_id = ? AND status = 'CLAIMED' AND claim_token = ?`,
          bytes,
          completedAtMs,
          claim.generationId,
          claim.revisionId,
          claim.claimToken,
        ).changes !== 1
      )
        throw new CognitionVectorStoreCorrupt();
      if (activate) this.activateInsideTransaction(claim.generationId, completedAtMs);
    });
  }

  failClaimRetry(claim: VectorItemClaim, errorCode: string, dueAtMs: number): void {
    if (
      this.db.run(
        `UPDATE app_cognition_vector_items
       SET status = 'PENDING', attempt_count = attempt_count + 1, due_at_ms = ?,
           claim_token = NULL, lease_until_ms = NULL, last_error_code = ?
       WHERE generation_id = ? AND revision_id = ? AND status = 'CLAIMED' AND claim_token = ?`,
        dueAtMs,
        errorCode,
        claim.generationId,
        claim.revisionId,
        claim.claimToken,
      ).changes !== 1
    )
      throw new CognitionVectorStoreCorrupt();
  }

  failGeneration(claim: VectorItemClaim | null, generationId: string, errorCode: string, nowMs: number): void {
    this.db.transaction(() => {
      this.db.run(
        `DELETE FROM app_cognition_vector_generations
         WHERE generation_id != ? AND status IN ('FAILED', 'RETIRED')`,
        generationId,
      );
      if (claim !== null) {
        this.db.run(
          `UPDATE app_cognition_vector_items
           SET status = 'FAILED', attempt_count = attempt_count + 1,
               claim_token = NULL, lease_until_ms = NULL, last_error_code = ?
           WHERE generation_id = ? AND revision_id = ? AND status = 'CLAIMED' AND claim_token = ?`,
          errorCode,
          claim.generationId,
          claim.revisionId,
          claim.claimToken,
        );
      }
      if (
        this.db.run(
          `UPDATE app_cognition_vector_generations
         SET status = 'FAILED', last_error_code = ?, terminal_at_ms = ?
         WHERE generation_id = ? AND status = 'BUILDING'`,
          errorCode,
          nowMs,
          generationId,
        ).changes !== 1
      )
        throw new CognitionVectorStoreCorrupt();
    });
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.db.run(
      `UPDATE app_cognition_vector_items
       SET status = 'PENDING', due_at_ms = ?, claim_token = NULL, lease_until_ms = NULL,
           last_error_code = 'VECTOR_GENERATION_LEASE_EXPIRED'
       WHERE status = 'CLAIMED' AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    ).changes;
  }

  completedItemCount(generationId: string): number {
    return (
      this.db.get<{ count: number }>(
        `SELECT count(*) AS count FROM app_cognition_vector_items
       WHERE generation_id = ? AND status = 'COMPLETED'`,
        generationId,
      )?.count ?? 0
    );
  }

  activateGeneration(generationId: string, activatedAtMs: number): VectorGenerationRecord {
    return this.db.transaction(() => {
      this.activateInsideTransaction(generationId, activatedAtMs);
      return this.requireGeneration(generationId);
    });
  }

  query(input: {
    readonly generationId: string;
    readonly eligibleRevisionIds: readonly string[];
    readonly queryVector: Float32Array;
    readonly limit: number;
  }): readonly { readonly revisionId: string; readonly cognitionId: string; readonly score: number }[] {
    if (input.eligibleRevisionIds.length === 0) return [];
    const eligibleJson = JSON.stringify(input.eligibleRevisionIds);
    if (Buffer.byteLength(eligibleJson, 'utf8') > 16 * 1024 * 1024) {
      throw new CognitionVectorQueryCapacityExceeded('eligible revision set exceeds its byte bound');
    }
    const queryBytes = Buffer.from(input.queryVector.buffer, input.queryVector.byteOffset, input.queryVector.byteLength);
    this.db.initializeVectorSearch();
    return this.db
      .all<{ revision_id: string; cognition_id: string; distance: number }>(
        `SELECT item.revision_id, item.cognition_id,
              vec_distance_cosine(item.vector, ?) AS distance
       FROM app_cognition_vector_items AS item
       WHERE item.generation_id = ? AND item.status = 'COMPLETED'
         AND item.revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
       ORDER BY distance, item.revision_id LIMIT ?`,
        queryBytes,
        input.generationId,
        eligibleJson,
        input.limit,
      )
      .map((row) => ({
        revisionId: row.revision_id,
        cognitionId: row.cognition_id,
        score: 1 - row.distance,
      }));
  }

  private requireGeneration(generationId: string): VectorGenerationRecord {
    const generation = this.generation(generationId);
    if (generation === null) throw new CognitionVectorStoreCorrupt();
    return generation;
  }

  private activateInsideTransaction(generationId: string, activatedAtMs: number): void {
    const generation = this.requireGeneration(generationId);
    if (generation.status !== 'BUILDING' || this.completedItemCount(generationId) !== generation.expectedItemCount)
      throw new CognitionVectorStoreCorrupt('an incomplete vector generation cannot activate');
    this.db.run(
      `UPDATE app_cognition_vector_generations
       SET status = 'RETIRED', terminal_at_ms = ? WHERE status = 'ACTIVE'`,
      activatedAtMs,
    );
    if (
      this.db.run(
        `UPDATE app_cognition_vector_generations
       SET status = 'ACTIVE', activated_at_ms = ?
       WHERE generation_id = ? AND status = 'BUILDING'`,
        activatedAtMs,
        generationId,
      ).changes !== 1
    )
      throw new CognitionVectorStoreCorrupt();
    this.db.run(`DELETE FROM app_cognition_vector_generations WHERE status IN ('FAILED', 'RETIRED')`);
  }

  private requireClaim(generationId: string, revisionId: string): VectorItemClaim {
    const claim = this.claimedItem(generationId, revisionId);
    if (claim === null) throw new CognitionVectorStoreCorrupt();
    return claim;
  }

  private toGeneration(row: GenerationRow): VectorGenerationRecord {
    if (!['BUILDING', 'ACTIVE', 'FAILED', 'RETIRED'].includes(row.status) || row.normalization !== 'L2') throw new CognitionVectorStoreCorrupt();
    return {
      generationId: row.generation_id,
      profileId: row.profile_id,
      profileGeneration: row.profile_generation,
      destinationFingerprint: row.destination_fingerprint,
      capabilityFingerprint: row.capability_fingerprint,
      modelId: row.model_id,
      dimension: row.dimension,
      normalization: 'L2',
      permissionId: row.permission_id,
      permissionGeneration: row.permission_generation,
      deletionGeneration: row.deletion_generation,
      cognitionWatermark: row.cognition_watermark,
      currentHeadDigest: row.current_head_digest,
      expectedItemCount: row.expected_item_count,
      status: row.status as VectorGenerationStatus,
      lastErrorCode: row.last_error_code,
      createdAtMs: row.created_at_ms,
      activatedAtMs: row.activated_at_ms,
    };
  }
}
