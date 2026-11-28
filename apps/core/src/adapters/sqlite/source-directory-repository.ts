import { randomUUID } from 'node:crypto';
import {
  DIRECTORY_ENTRY_IDENTITY_QUALITIES,
  DIRECTORY_RECONCILIATION_OUTCOMES,
  type DirectoryBindingCursor,
  type DirectoryBindingRecord,
  type DirectoryEntryIdentityQuality,
  type DirectoryEntryPageRecord,
  type DirectoryEntryRecord,
  type DirectoryReconcileEntry,
  type DirectoryReconciliationOutcome,
  type DirectoryScanClaim,
  type DirectoryScanCounts,
  type DirectoryScanOperationRecord,
  type DirectoryScanOperationState,
} from '../../modules/source-evidence/source-directory-contract.js';
import type { SourceDirectoryRepository } from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import { SqliteSourceOrganizationRepository } from './source-organization-repository.js';

interface BindingRow {
  binding_id: string;
  user_id: string;
  root_path: string;
  root_dev: string | null;
  root_ino: string | null;
  smb_root_identity: string | null;
  state: string;
  scan_generation: number;
  created_at_ms: number;
  updated_at_ms: number;
}

interface EntryRow {
  binding_id: string;
  relative_path: string;
  identity_quality: string;
  entry_dev: string | null;
  entry_ino: string | null;
  smb_object_witness: string | null;
  byte_length: number | null;
  mtime_ns: string | null;
  content_sha256: string | null;
  source_id: string | null;
  last_outcome: string | null;
  last_scan_generation: number;
  updated_at_ms: number;
}

interface EntryPageRow extends EntryRow {
  entry_row_id: string;
}

interface ReconcileEntryRow extends EntryRow {
  active_source_generation: number | null;
}

interface ScanRow {
  operation_id: string;
  binding_id: string;
  scan_generation: number;
  state: string;
  claim_token: string | null;
  lease_until_ms: number | null;
  attempt_count: number;
  next_retry_at_ms: number | null;
  root_dev: string | null;
  root_ino: string | null;
  authorization_generation: number;
  parser_fingerprint: string;
  deadline_at_ms: number;
  count_new: number;
  count_changed: number;
  count_moved: number;
  count_missing: number;
  count_unsupported: number;
  count_gap: number;
  last_error_code: string | null;
  started_at_ms: number | null;
  finished_at_ms: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

const BINDING_COLUMNS = `binding_id, user_id, root_path, root_dev, root_ino, smb_root_identity, state,
       scan_generation, created_at_ms, updated_at_ms`;

const ENTRY_COLUMNS = `binding_id, relative_path, identity_quality, entry_dev, entry_ino, smb_object_witness,
       byte_length, mtime_ns, content_sha256, source_id, last_outcome,
       last_scan_generation, updated_at_ms`;

const SCAN_COLUMNS = `operation_id, binding_id, scan_generation, state, claim_token, lease_until_ms,
       attempt_count, next_retry_at_ms, root_dev, root_ino, authorization_generation,
       parser_fingerprint, deadline_at_ms, count_new, count_changed, count_moved,
       count_missing, count_unsupported, count_gap, last_error_code, started_at_ms,
       finished_at_ms, created_at_ms, updated_at_ms`;

function bindingFromRow(row: BindingRow | undefined): DirectoryBindingRecord | null {
  if (row === undefined) return null;
  if (row.state !== 'ACTIVE' && row.state !== 'SUSPENDED' && row.state !== 'RETIRED') {
    throw new SourceEvidenceStateCorrupt();
  }
  return {
    bindingId: row.binding_id,
    userId: row.user_id,
    rootPath: row.root_path,
    rootDev: row.root_dev,
    rootIno: row.root_ino,
    ...(row.smb_root_identity == null ? {} : { smbRootIdentity: row.smb_root_identity }),
    state: row.state,
    scanGeneration: row.scan_generation,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function entryFromRow(row: EntryRow): DirectoryEntryRecord {
  if (
    !DIRECTORY_ENTRY_IDENTITY_QUALITIES.includes(row.identity_quality as DirectoryEntryIdentityQuality) ||
    (row.last_outcome !== null && !DIRECTORY_RECONCILIATION_OUTCOMES.includes(row.last_outcome as DirectoryReconciliationOutcome))
  ) {
    throw new SourceEvidenceStateCorrupt();
  }
  return {
    bindingId: row.binding_id,
    relativePath: row.relative_path,
    identityQuality: row.identity_quality as DirectoryEntryIdentityQuality,
    entryDev: row.entry_dev,
    entryIno: row.entry_ino,
    ...(row.smb_object_witness == null ? {} : { smbObjectWitness: row.smb_object_witness }),
    byteLength: row.byte_length,
    mtimeNs: row.mtime_ns,
    contentSha256: row.content_sha256,
    sourceId: row.source_id,
    lastOutcome: row.last_outcome as DirectoryReconciliationOutcome | null,
    lastScanGeneration: row.last_scan_generation,
    updatedAtMs: row.updated_at_ms,
  };
}

function scanFromRow(row: ScanRow | undefined): DirectoryScanOperationRecord | null {
  if (row === undefined) return null;
  return {
    operationId: row.operation_id,
    bindingId: row.binding_id,
    scanGeneration: row.scan_generation,
    state: row.state as DirectoryScanOperationState,
    claimToken: row.claim_token,
    leaseUntilMs: row.lease_until_ms,
    attemptCount: row.attempt_count,
    nextRetryAtMs: row.next_retry_at_ms,
    rootDev: row.root_dev,
    rootIno: row.root_ino,
    authorizationGeneration: row.authorization_generation,
    parserFingerprint: row.parser_fingerprint,
    deadlineAtMs: row.deadline_at_ms,
    counts: {
      new: row.count_new,
      changed: row.count_changed,
      moved: row.count_moved,
      missing: row.count_missing,
      unsupported: row.count_unsupported,
      gap: row.count_gap,
    },
    lastErrorCode: row.last_error_code,
    startedAtMs: row.started_at_ms,
    finishedAtMs: row.finished_at_ms,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

/** SQLite directory binding/scan leaf; every statement is confined to se_directory_* tables. */
export abstract class SqliteSourceDirectoryRepository extends SqliteSourceOrganizationRepository implements SourceDirectoryRepository {
  findDirectoryBinding(bindingId: string): DirectoryBindingRecord | null {
    return bindingFromRow(this.db.get<BindingRow>(`SELECT ${BINDING_COLUMNS} FROM se_directory_bindings WHERE binding_id = ?`, bindingId));
  }

  findDirectoryBindingByRoot(userId: string, rootPath: string): DirectoryBindingRecord | null {
    return bindingFromRow(
      this.db.get<BindingRow>(
        `SELECT ${BINDING_COLUMNS} FROM se_directory_bindings
       WHERE user_id = ? AND root_path = ? AND state IN ('ACTIVE', 'SUSPENDED')`,
        userId,
        rootPath,
      ),
    );
  }

  listDirectoryBindingsPage(input: { userId: string; after: DirectoryBindingCursor | null; limit: number }): DirectoryBindingRecord[] {
    const stateRank = `CASE state WHEN 'ACTIVE' THEN 0 WHEN 'SUSPENDED' THEN 1 ELSE 2 END`;
    const after = input.after;
    return this.db
      .all<BindingRow>(
        `SELECT ${BINDING_COLUMNS} FROM se_directory_bindings
         WHERE user_id = ?
           AND (? IS NULL OR ${stateRank} > ?
             OR (${stateRank} = ? AND created_at_ms > ?)
             OR (${stateRank} = ? AND created_at_ms = ? AND binding_id COLLATE BINARY > ?))
         ORDER BY ${stateRank}, created_at_ms, binding_id COLLATE BINARY
         LIMIT ?`,
        input.userId,
        after?.bindingId ?? null,
        after?.stateRank ?? 0,
        after?.stateRank ?? 0,
        after?.createdAtMs ?? 0,
        after?.stateRank ?? 0,
        after?.createdAtMs ?? 0,
        after?.bindingId ?? '',
        input.limit,
      )
      .map((row) => {
        const binding = bindingFromRow(row);
        if (binding === null) throw new SourceEvidenceStateCorrupt();
        return binding;
      });
  }

  countDirectoryEntries(bindingId: string): number {
    return this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_directory_entries WHERE binding_id = ?`, bindingId)?.count ?? 0;
  }

  countDirectoryActiveSources(bindingId: string): number {
    return (
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count
       FROM se_directory_entries AS entry
       JOIN se_sources AS source ON source.source_id = entry.source_id
       WHERE entry.binding_id = ? AND source.lifecycle_state = 'ACTIVE'`,
        bindingId,
      )?.count ?? 0
    );
  }

  insertDirectoryBinding(record: DirectoryBindingRecord): void {
    if (
      this.db.run(
        `INSERT INTO se_directory_bindings (
         binding_id, user_id, root_path, root_dev, root_ino, state,
         scan_generation, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.bindingId,
        record.userId,
        record.rootPath,
        record.rootDev,
        record.rootIno,
        record.state,
        record.scanGeneration,
        record.createdAtMs,
        record.updatedAtMs,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  bindDirectorySmbIdentity(bindingId: string, identity: string): boolean {
    return (
      this.db.run(
        `UPDATE se_directory_bindings SET smb_root_identity = ?
       WHERE binding_id = ? AND state = 'ACTIVE' AND smb_root_identity IS NULL`,
        identity,
        bindingId,
      ).changes === 1
    );
  }

  updateDirectoryBindingState(bindingId: string, state: DirectoryBindingRecord['state'], nowMs: number): void {
    if (this.db.run(`UPDATE se_directory_bindings SET state = ?, updated_at_ms = ? WHERE binding_id = ?`, state, nowMs, bindingId).changes !== 1)
      throw new SourceEvidenceStateCorrupt();
  }

  bumpDirectoryScanGeneration(bindingId: string, scanGeneration: number, nowMs: number): boolean {
    return (
      this.db.run(
        `UPDATE se_directory_bindings
       SET scan_generation = ?, updated_at_ms = ?
       WHERE binding_id = ? AND scan_generation = ?`,
        scanGeneration,
        nowMs,
        bindingId,
        scanGeneration - 1,
      ).changes === 1
    );
  }

  listDirectoryEntries(bindingId: string): DirectoryEntryRecord[] {
    return this.db
      .all<EntryRow>(
        `SELECT ${ENTRY_COLUMNS} FROM se_directory_entries
       WHERE binding_id = ? ORDER BY relative_path`,
        bindingId,
      )
      .map(entryFromRow);
  }

  findDirectoryEntryRelativePath(input: { bindingId: string; rowId: string }): string | null {
    return (
      this.db.get<{ relative_path: string }>(
        `SELECT relative_path FROM se_directory_entries
         WHERE binding_id = ? AND rowid = ?`,
        input.bindingId,
        input.rowId,
      )?.relative_path ?? null
    );
  }

  listDirectoryEntriesPage(input: { bindingId: string; afterRelativePath: string | null; limit: number }): DirectoryEntryPageRecord[] {
    return this.db
      .all<EntryPageRow>(
        `SELECT CAST(rowid AS TEXT) AS entry_row_id, ${ENTRY_COLUMNS} FROM se_directory_entries
       WHERE binding_id = ? AND (? IS NULL OR relative_path > ?)
       ORDER BY relative_path LIMIT ?`,
        input.bindingId,
        input.afterRelativePath,
        input.afterRelativePath,
        input.limit,
      )
      .map((row) => ({ ...entryFromRow(row), rowId: row.entry_row_id }));
  }

  listDirectoryReconcileEntriesPage(input: { bindingId: string; afterRelativePath: string | null; limit: number }): DirectoryReconcileEntry[] {
    return this.db
      .all<ReconcileEntryRow>(
        `SELECT entry.binding_id, entry.relative_path, entry.identity_quality,
                entry.entry_dev, entry.entry_ino, entry.smb_object_witness, entry.byte_length, entry.mtime_ns,
                entry.content_sha256, entry.source_id, entry.last_outcome,
                entry.last_scan_generation, entry.updated_at_ms,
                source.source_generation AS active_source_generation
         FROM se_directory_entries AS entry
         LEFT JOIN se_sources AS source
           ON source.source_id = entry.source_id AND source.lifecycle_state = 'ACTIVE'
         WHERE entry.binding_id = ? AND (? IS NULL OR entry.relative_path > ?)
         ORDER BY entry.relative_path LIMIT ?`,
        input.bindingId,
        input.afterRelativePath,
        input.afterRelativePath,
        input.limit,
      )
      .map((row) => ({ ...entryFromRow(row), activeSourceGeneration: row.active_source_generation }));
  }

  upsertDirectoryEntry(entry: DirectoryEntryRecord): void {
    if (
      this.db.run(
        `INSERT INTO se_directory_entries (
         binding_id, relative_path, identity_quality, entry_dev, entry_ino, smb_object_witness,
         byte_length, mtime_ns, content_sha256, source_id, last_outcome,
         last_scan_generation, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (binding_id, relative_path) DO UPDATE SET
         identity_quality = excluded.identity_quality,
         entry_dev = excluded.entry_dev,
         entry_ino = excluded.entry_ino,
         smb_object_witness = excluded.smb_object_witness,
         byte_length = excluded.byte_length,
         mtime_ns = excluded.mtime_ns,
         content_sha256 = excluded.content_sha256,
         source_id = excluded.source_id,
         last_outcome = excluded.last_outcome,
         last_scan_generation = excluded.last_scan_generation,
         updated_at_ms = excluded.updated_at_ms`,
        entry.bindingId,
        entry.relativePath,
        entry.identityQuality,
        entry.entryDev,
        entry.entryIno,
        entry.smbObjectWitness ?? null,
        entry.byteLength,
        entry.mtimeNs,
        entry.contentSha256,
        entry.sourceId,
        entry.lastOutcome,
        entry.lastScanGeneration,
        entry.updatedAtMs,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  deleteDirectoryEntry(bindingId: string, relativePath: string): void {
    this.db.run(`DELETE FROM se_directory_entries WHERE binding_id = ? AND relative_path = ?`, bindingId, relativePath);
  }

  insertDirectoryScanOperation(operation: DirectoryScanOperationRecord): void {
    if (
      this.db.run(
        `INSERT INTO se_directory_scan_operations (
         operation_id, binding_id, scan_generation, state, claim_token, lease_until_ms,
         attempt_count, next_retry_at_ms, root_dev, root_ino, authorization_generation,
         parser_fingerprint, deadline_at_ms, count_new, count_changed, count_moved,
         count_missing, count_unsupported, count_gap, last_error_code, started_at_ms,
         finished_at_ms, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, ?, ?)`,
        operation.operationId,
        operation.bindingId,
        operation.scanGeneration,
        operation.state,
        operation.rootDev,
        operation.rootIno,
        operation.authorizationGeneration,
        operation.parserFingerprint,
        operation.deadlineAtMs,
        operation.createdAtMs,
        operation.updatedAtMs,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  findActiveDirectoryScan(bindingId: string): DirectoryScanOperationRecord | null {
    return scanFromRow(
      this.db.get<ScanRow>(
        `SELECT ${SCAN_COLUMNS} FROM se_directory_scan_operations
       WHERE binding_id = ? AND state IN ('PENDING', 'RUNNING')
       ORDER BY scan_generation DESC LIMIT 1`,
        bindingId,
      ),
    );
  }

  findDirectoryScanOperation(operationId: string): DirectoryScanOperationRecord | null {
    return scanFromRow(this.db.get<ScanRow>(`SELECT ${SCAN_COLUMNS} FROM se_directory_scan_operations WHERE operation_id = ?`, operationId));
  }

  latestDirectoryScanOperation(bindingId: string): DirectoryScanOperationRecord | null {
    return scanFromRow(
      this.db.get<ScanRow>(
        `SELECT ${SCAN_COLUMNS} FROM se_directory_scan_operations
       WHERE binding_id = ? ORDER BY scan_generation DESC LIMIT 1`,
        bindingId,
      ),
    );
  }

  claimDueDirectoryScans(nowMs: number, limit: number, leaseMs: number): DirectoryScanClaim[] {
    const due = this.db.all<{ operation_id: string; deadline_at_ms: number }>(
      `SELECT operation_id, deadline_at_ms FROM se_directory_scan_operations
       WHERE state = 'PENDING' AND (next_retry_at_ms IS NULL OR next_retry_at_ms <= ?)
       ORDER BY scan_generation, operation_id LIMIT ?`,
      nowMs,
      limit,
    );
    const claims: DirectoryScanClaim[] = [];
    for (const row of due) {
      const claimToken = randomUUID();
      const leaseUntilMs = nowMs + leaseMs;
      if (
        this.db.run(
          `UPDATE se_directory_scan_operations
         SET state = 'RUNNING', claim_token = ?, lease_until_ms = ?,
             next_retry_at_ms = NULL, updated_at_ms = ?
         WHERE operation_id = ? AND state = 'PENDING'`,
          claimToken,
          leaseUntilMs,
          nowMs,
          row.operation_id,
        ).changes !== 1
      )
        continue;
      claims.push({
        operationId: row.operation_id,
        claimToken,
        leaseUntilMs,
        deadlineAtMs: row.deadline_at_ms,
      });
    }
    return claims;
  }

  claimedDirectoryScan(claimToken: string): DirectoryScanOperationRecord | null {
    return scanFromRow(
      this.db.get<ScanRow>(
        `SELECT ${SCAN_COLUMNS} FROM se_directory_scan_operations
       WHERE claim_token = ? AND state = 'RUNNING'`,
        claimToken,
      ),
    );
  }

  isDirectoryScanClaimCurrent(operationId: string, claimToken: string): boolean {
    return (
      this.db.get(`SELECT 1 FROM se_directory_scan_operations WHERE operation_id = ? AND claim_token = ? AND state = 'RUNNING'`, operationId, claimToken) !==
      undefined
    );
  }

  renewDirectoryScanClaim(claimToken: string, leaseUntilMs: number, nowMs: number): boolean {
    return (
      this.db.run(
        `UPDATE se_directory_scan_operations
       SET lease_until_ms = ?, updated_at_ms = ?
       WHERE claim_token = ? AND state = 'RUNNING'`,
        leaseUntilMs,
        nowMs,
        claimToken,
      ).changes === 1
    );
  }

  beginDirectoryScanExecution(operationId: string, nowMs: number): void {
    if (
      this.db.run(
        `UPDATE se_directory_scan_operations
       SET count_new = 0, count_changed = 0, count_moved = 0, count_missing = 0,
           count_unsupported = 0, count_gap = 0, last_error_code = NULL,
           started_at_ms = COALESCE(started_at_ms, ?), updated_at_ms = ?
       WHERE operation_id = ? AND state = 'RUNNING'`,
        nowMs,
        nowMs,
        operationId,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  completeDirectoryScan(
    claimToken: string,
    input: {
      state: 'COMPLETED' | 'COMPLETED_WITH_GAPS' | 'REVOKED';
      counts: DirectoryScanCounts;
      lastErrorCode: string | null;
      finishedAtMs: number;
    },
  ): void {
    if (
      this.db.run(
        `UPDATE se_directory_scan_operations
       SET state = ?, claim_token = NULL, lease_until_ms = NULL,
           count_new = ?, count_changed = ?, count_moved = ?, count_missing = ?,
           count_unsupported = ?, count_gap = ?, last_error_code = ?,
           finished_at_ms = ?, updated_at_ms = ?
       WHERE claim_token = ? AND state = 'RUNNING'`,
        input.state,
        input.counts.new,
        input.counts.changed,
        input.counts.moved,
        input.counts.missing,
        input.counts.unsupported,
        input.counts.gap,
        input.lastErrorCode,
        input.finishedAtMs,
        input.finishedAtMs,
        claimToken,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  failDirectoryScanClaim(
    claimToken: string,
    input: {
      errorCode: string;
      nextRetryAtMs: number | null;
      terminal: boolean;
      failedAtMs: number;
    },
  ): void {
    const changed = this.db.run(
      `UPDATE se_directory_scan_operations
       SET state = ?, claim_token = NULL, lease_until_ms = NULL, attempt_count = attempt_count + 1,
           next_retry_at_ms = ?, last_error_code = ?, finished_at_ms = ?, updated_at_ms = ?
       WHERE claim_token = ? AND state = 'RUNNING'`,
      input.terminal ? 'FAILED' : 'PENDING',
      input.nextRetryAtMs,
      input.errorCode,
      input.terminal ? input.failedAtMs : null,
      input.failedAtMs,
      claimToken,
    ).changes;
    if (changed > 1) throw new SourceEvidenceStateCorrupt();
  }

  recoverExpiredDirectoryScanClaims(nowMs: number): number {
    return this.db.run(
      `UPDATE se_directory_scan_operations
       SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
           next_retry_at_ms = NULL, updated_at_ms = ?
       WHERE state = 'RUNNING' AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    ).changes;
  }
}
