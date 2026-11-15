import { DataLifecycleStateCorrupt } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  parsePortableArchiveCutDescriptor,
  parsePortableSnapshotIdentity,
  portableContentPinDigest,
} from '../../modules/data-lifecycle/portable-archive-cut.js';
import {
  isPortableArchiveLeafName,
  parsePortableDirectoryIdentity,
  parsePortableFileIdentity,
  parsePortableTargetPathToken,
} from '../../modules/data-lifecycle/portable-archive-facts.js';
import {
  allowsPortableArchiveTransition,
  type PortableArchiveOperationState,
  type PortableArchiveOperationStore,
  type PortableArchiveOperationView,
  type PortableArchivePublishedFile,
  type PortableArchivePublishIntent,
  type PortableArchiveTargetBinding,
  type PortableContentPin,
} from '../../modules/data-lifecycle/portable-archive-operation-contract.js';
import type { SqliteDatabase } from './database.js';

import {
  exactBinary,
  invalidState,
  MAX_PORTABLE_PINS,
  OPERATION_SELECT,
  type OperationRow,
  PIN_INSERT_BATCH_SIZE,
  type PinRow,
  toView,
  validNonnegative,
  validSha256,
  validText,
} from './portable-archive-operation-mapping.js';

export class SqlitePortableArchiveOperationRepository implements PortableArchiveOperationStore {
  constructor(private readonly db: SqliteDatabase) {}

  createRequested(input: { operationId: string; userId: string; createdAtMs: number; expiresAtMs: number }): void {
    if (
      input.operationId.length === 0 ||
      input.operationId.length > 128 ||
      input.userId.length === 0 ||
      input.userId.length > 128 ||
      !validNonnegative(input.createdAtMs) ||
      !validNonnegative(input.expiresAtMs) ||
      input.expiresAtMs < input.createdAtMs
    )
      invalidState();
    if (
      this.db.run(
        `INSERT INTO dl_portable_archive_operations (
         operation_id, user_id, state, format_version,
         completed_items, total_items, completed_bytes, total_bytes, cleanup_state,
         created_at_ms, expires_at_ms, updated_at_ms
       ) VALUES (?, ?, 'REQUESTED', 1, 0, 0, 0, 0, 'PENDING', ?, ?, ?)`,
        input.operationId,
        input.userId,
        input.createdAtMs,
        input.expiresAtMs,
        input.createdAtMs,
      ).changes !== 1
    )
      invalidState();
  }

  find(operationId: string): PortableArchiveOperationView | null {
    const row = this.db.get<OperationRow>(`${OPERATION_SELECT} WHERE operation_id = ?`, operationId);
    return row === undefined ? null : toView(row);
  }

  findCurrent(userId: string): PortableArchiveOperationView | null {
    const row = this.db.get<OperationRow>(
      `${OPERATION_SELECT} INDEXED BY dl_portable_archive_operations_current
       WHERE user_id = ? ORDER BY created_at_ms DESC, operation_id DESC LIMIT 1`,
      userId,
    );
    return row === undefined ? null : toView(row);
  }

  listRecoveryCandidates(input: {
    nowMs: number;
    limit: number;
    beforeUpdatedAtMs?: number | undefined;
    after?: { readonly updatedAtMs: number; readonly operationId: string } | undefined;
  }): readonly PortableArchiveOperationView[] {
    if (
      !validNonnegative(input.nowMs) ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 128 ||
      (input.beforeUpdatedAtMs !== undefined && !validNonnegative(input.beforeUpdatedAtMs)) ||
      (input.after !== undefined && (!validNonnegative(input.after.updatedAtMs) || !validText(input.after.operationId, 128)))
    )
      invalidState();
    const beforeClause = input.beforeUpdatedAtMs === undefined ? '' : 'AND updated_at_ms < ?';
    const afterClause = input.after === undefined ? '' : 'AND (updated_at_ms, operation_id) > (?, ?)';
    const parameters: (number | string)[] = [input.nowMs];
    if (input.beforeUpdatedAtMs !== undefined) parameters.push(input.beforeUpdatedAtMs);
    if (input.after !== undefined) {
      parameters.push(input.after.updatedAtMs, input.after.operationId);
    }
    parameters.push(input.limit);
    return this.db
      .all<OperationRow>(
        `${OPERATION_SELECT} INDEXED BY dl_portable_archive_operations_recovery_cursor
       WHERE (
         state IN ('REQUESTED', 'PREPARING_CUT', 'ENCRYPTING', 'VERIFYING', 'PUBLISH_INTENT', 'PUBLISHING', 'CLEANUP_PENDING')
          OR (state = 'CUT_READY' AND expires_at_ms <= ?)
          OR (state IN ('CANCELLED', 'FAILED', 'EXPIRED') AND cleanup_state <> 'RELEASED')
       )
       ${beforeClause}
       ${afterClause}
       ORDER BY updated_at_ms ASC, operation_id ASC
       LIMIT ?`,
        ...parameters,
      )
      .map(toView);
  }

  listDatabaseReplacementCandidates(input: { limit: number; afterOperationId?: string | undefined }): readonly PortableArchiveOperationView[] {
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 128 ||
      (input.afterOperationId !== undefined && !validText(input.afterOperationId, 128))
    )
      invalidState();
    const afterClause = input.afterOperationId === undefined ? '' : 'AND operation_id > ? COLLATE BINARY';
    const parameters: (string | number)[] = [];
    if (input.afterOperationId !== undefined) parameters.push(input.afterOperationId);
    parameters.push(input.limit);
    return this.db
      .all<OperationRow>(
        `${OPERATION_SELECT} INDEXED BY sqlite_autoindex_dl_portable_archive_operations_1
       WHERE (state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED') OR cleanup_state <> 'RELEASED')
       ${afterClause}
       ORDER BY operation_id COLLATE BINARY ASC
       LIMIT ?`,
        ...parameters,
      )
      .map(toView);
  }

  /** Proves that installation lifecycle can move this database without carrying live archive work. */
  assertInstallationLifecycleHandoffReady(): void {
    const tables = this.db
      .all<{ readonly name: string }>(
        `SELECT name
         FROM sqlite_schema
         WHERE type = 'table'
           AND name IN ('dl_portable_archive_operations', 'dl_portable_content_pins')
         ORDER BY name COLLATE BINARY`,
      )
      .map(({ name }) => name);
    if (tables.length === 0) return;
    if (tables.length !== 2 || tables[0] !== 'dl_portable_archive_operations' || tables[1] !== 'dl_portable_content_pins') {
      throw new Error('PORTABLE_ARCHIVE_LIFECYCLE_HANDOFF_SCHEMA_INCOMPLETE');
    }
    if (this.listDatabaseReplacementCandidates({ limit: 1 }).length !== 0) {
      throw new Error('PORTABLE_ARCHIVE_LIFECYCLE_HANDOFF_BLOCKED');
    }
    const pins = this.db.get<{ count: number }>('SELECT count(*) AS count FROM dl_portable_content_pins')?.count;
    if (pins !== 0) throw new Error('PORTABLE_ARCHIVE_LIFECYCLE_HANDOFF_PINS_REMAIN');
  }

  beginPreparingCut(operationId: string, scratchLeafToken: string, nowMs: number): boolean {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(scratchLeafToken) || !validNonnegative(nowMs)) invalidState();
    return this.transition(operationId, 'REQUESTED', 'PREPARING_CUT', nowMs, `scratch_leaf_token = ?`, scratchLeafToken);
  }

  recordSnapshotIdentity(operationId: string, snapshotIdentityScj1: Buffer, nowMs: number): boolean {
    const identity = exactBinary(snapshotIdentityScj1, 16 * 1024);
    if (!validNonnegative(nowMs)) invalidState();
    try {
      parsePortableSnapshotIdentity(identity);
    } catch {
      invalidState();
    }
    return (
      this.db.run(
        `UPDATE dl_portable_archive_operations
       SET snapshot_identity_scj1 = ?, updated_at_ms = max(updated_at_ms, ?)
       WHERE operation_id = ? AND state = 'PREPARING_CUT' AND snapshot_identity_scj1 IS NULL`,
        identity,
        nowMs,
        operationId,
      ).changes === 1
    );
  }

  insertPins(operationId: string, pins: readonly PortableContentPin[]): number {
    if (
      pins.length > PIN_INSERT_BATCH_SIZE ||
      pins.some(
        (pin) =>
          pin.contentId.length === 0 ||
          pin.contentId.length > 512 ||
          !validSha256(pin.contentSha256) ||
          !validNonnegative(pin.expectedBytes) ||
          !Number.isSafeInteger(pin.pinGeneration) ||
          pin.pinGeneration < 1,
      )
    )
      invalidState();
    try {
      return this.db.transaction(() => {
        const operation = this.db.get<{ readonly state: string; readonly cut_descriptor_scj1: Buffer | null }>(
          'SELECT state, cut_descriptor_scj1 FROM dl_portable_archive_operations WHERE operation_id = ?',
          operationId,
        );
        if (operation?.state !== 'PREPARING_CUT' || operation.cut_descriptor_scj1 !== null) return 0;
        return this.db.runMany(
          `INSERT INTO dl_portable_content_pins (
             operation_id, content_id, content_sha256, expected_bytes, pin_generation
           ) VALUES (?, ?, ?, ?, ?)`,
          pins.map((pin) => [operationId, pin.contentId, pin.contentSha256, pin.expectedBytes, pin.pinGeneration]),
        );
      });
    } catch (error) {
      if (error instanceof DataLifecycleStateCorrupt) throw error;
      throw new DataLifecycleStateCorrupt();
    }
  }

  stageCut(input: {
    operationId: string;
    cutDescriptorScj1: Buffer;
    cutDescriptorSha256: string;
    totalItems: number;
    totalBytes: number;
    nowMs: number;
  }): boolean {
    const descriptor = exactBinary(input.cutDescriptorScj1, 16 * 1024 * 1024);
    if (!validSha256(input.cutDescriptorSha256) || !validNonnegative(input.totalItems) || !validNonnegative(input.totalBytes) || !validNonnegative(input.nowMs))
      invalidState();
    try {
      return this.db.transaction(() => {
        const operation = this.find(input.operationId);
        if (operation?.state !== 'PREPARING_CUT' || operation.snapshotIdentityScj1 === null) return false;
        const cut = parsePortableArchiveCutDescriptor({
          descriptor,
          expectedSha256: input.cutDescriptorSha256,
          expectedOperationId: input.operationId,
        });
        const snapshot = parsePortableSnapshotIdentity(operation.snapshotIdentityScj1);
        let pinCount = 0;
        let pinnedBytes = 0;
        const database = this.db;
        const pins = function* (): Iterable<PortableContentPin> {
          let afterContentId: string | null = null;
          // This is a finite, monotonic cursor over the durable pin primary
          // key. It avoids both an O(n) result array and the driver's unsafe
          // deferred statement finalization path after a database closes.
          while (true) {
            const rows: readonly PinRow[] =
              afterContentId === null
                ? database.all<PinRow>(
                    `SELECT content_id, content_sha256, expected_bytes, pin_generation
                 FROM dl_portable_content_pins
                 WHERE operation_id = ?
                 ORDER BY content_id COLLATE BINARY ASC
                 LIMIT ?`,
                    input.operationId,
                    PIN_INSERT_BATCH_SIZE,
                  )
                : database.all<PinRow>(
                    `SELECT content_id, content_sha256, expected_bytes, pin_generation
                 FROM dl_portable_content_pins
                 WHERE operation_id = ? AND content_id > ? COLLATE BINARY
                 ORDER BY content_id COLLATE BINARY ASC
                 LIMIT ?`,
                    input.operationId,
                    afterContentId,
                    PIN_INSERT_BATCH_SIZE,
                  );
            if (rows.length === 0) return;
            for (const row of rows) {
              const pin: PortableContentPin = {
                contentId: row.content_id,
                contentSha256: row.content_sha256,
                expectedBytes: row.expected_bytes,
                pinGeneration: row.pin_generation,
              };
              pinCount += 1;
              pinnedBytes += pin.expectedBytes;
              if (pinCount > MAX_PORTABLE_PINS || !Number.isSafeInteger(pinnedBytes)) invalidState();
              yield pin;
            }
            if (rows.length < PIN_INSERT_BATCH_SIZE) return;
            afterContentId = rows[rows.length - 1]!.content_id;
          }
        };
        const pinDigest = portableContentPinDigest(pins());
        if (
          !Number.isSafeInteger(pinnedBytes) ||
          cut.cutCreatedAtMs !== operation.createdAtMs ||
          cut.snapshotSha256 !== snapshot.sha256 ||
          cut.snapshotBytes !== snapshot.bytes ||
          cut.pinCount !== pinCount ||
          cut.pinDigest !== pinDigest ||
          input.totalItems < pinCount ||
          input.totalBytes < pinnedBytes
        )
          return false;
        return (
          this.db.run(
            `UPDATE dl_portable_archive_operations
           SET cut_descriptor_scj1 = ?, cut_descriptor_sha256 = ?, total_items = ?, total_bytes = ?, updated_at_ms = max(updated_at_ms, ?)
           WHERE operation_id = ? AND state = 'PREPARING_CUT' AND snapshot_identity_scj1 IS NOT NULL
             AND cut_descriptor_scj1 IS NULL AND cut_descriptor_sha256 IS NULL`,
            descriptor,
            input.cutDescriptorSha256,
            input.totalItems,
            input.totalBytes,
            input.nowMs,
            input.operationId,
          ).changes === 1
        );
      });
    } catch (error) {
      if (error instanceof DataLifecycleStateCorrupt) throw error;
      throw new DataLifecycleStateCorrupt();
    }
  }

  markCutReady(operationId: string, nowMs: number): boolean {
    if (!validNonnegative(nowMs)) invalidState();
    return (
      this.db.run(
        `UPDATE dl_portable_archive_operations
       SET state = 'CUT_READY', updated_at_ms = max(updated_at_ms, ?)
       WHERE operation_id = ? AND state = 'PREPARING_CUT'
         AND snapshot_identity_scj1 IS NOT NULL
         AND cut_descriptor_scj1 IS NOT NULL AND cut_descriptor_sha256 IS NOT NULL`,
        nowMs,
        operationId,
      ).changes === 1
    );
  }

  beginEncrypting(operationId: string, nowMs: number): boolean {
    return this.transition(operationId, 'CUT_READY', 'ENCRYPTING', nowMs);
  }

  recordTargetBinding(operationId: string, target: PortableArchiveTargetBinding, nowMs: number): boolean {
    const parent = exactBinary(target.targetParentIdentityScj1, 16 * 1024);
    if (
      !isPortableArchiveLeafName(target.targetLeafName) ||
      Buffer.byteLength(target.targetPathToken, 'utf8') < 1 ||
      Buffer.byteLength(target.targetPathToken, 'utf8') > 16 * 1024 ||
      !validNonnegative(nowMs)
    )
      invalidState();
    parsePortableDirectoryIdentity(parent, invalidState);
    const token = parsePortableTargetPathToken(target.targetPathToken, invalidState);
    if (token.leafName !== target.targetLeafName) invalidState();
    return (
      this.db.run(
        `UPDATE dl_portable_archive_operations
       SET target_parent_identity_scj1 = ?, target_leaf_name = ?, target_path_token = ?, updated_at_ms = max(updated_at_ms, ?)
       WHERE operation_id = ? AND state = 'ENCRYPTING'
         AND target_parent_identity_scj1 IS NULL AND target_leaf_name IS NULL AND target_path_token IS NULL`,
        parent,
        target.targetLeafName,
        target.targetPathToken,
        nowMs,
        operationId,
      ).changes === 1
    );
  }

  recordStagingIdentity(operationId: string, stagingIdentityScj1: Buffer, nowMs: number): boolean {
    const identity = exactBinary(stagingIdentityScj1, 16 * 1024);
    if (!validNonnegative(nowMs)) invalidState();
    parsePortableFileIdentity(identity, invalidState);
    return (
      this.db.run(
        `UPDATE dl_portable_archive_operations
         SET staging_identity_scj1 = ?, updated_at_ms = max(updated_at_ms, ?)
         WHERE operation_id = ? AND state = 'ENCRYPTING'
           AND target_parent_identity_scj1 IS NOT NULL AND target_leaf_name IS NOT NULL AND target_path_token IS NOT NULL
           AND staging_identity_scj1 IS NULL AND expected_sha256 IS NULL AND expected_bytes IS NULL`,
        identity,
        nowMs,
        operationId,
      ).changes === 1
    );
  }

  beginVerifying(operationId: string, nowMs: number): boolean {
    return this.transition(operationId, 'ENCRYPTING', 'VERIFYING', nowMs);
  }

  recordPublishIntent(operationId: string, intent: PortableArchivePublishIntent, nowMs: number): boolean {
    const parent = exactBinary(intent.targetParentIdentityScj1, 16 * 1024);
    const staging = exactBinary(intent.stagingIdentityScj1, 16 * 1024);
    if (
      !isPortableArchiveLeafName(intent.targetLeafName) ||
      Buffer.byteLength(intent.targetPathToken, 'utf8') < 1 ||
      Buffer.byteLength(intent.targetPathToken, 'utf8') > 16 * 1024 ||
      !validSha256(intent.expectedSha256) ||
      !validNonnegative(intent.expectedBytes) ||
      !validNonnegative(nowMs)
    )
      invalidState();
    parsePortableDirectoryIdentity(parent, invalidState);
    const token = parsePortableTargetPathToken(intent.targetPathToken, invalidState);
    if (token.leafName !== intent.targetLeafName) invalidState();
    const finalIdentity = parsePortableFileIdentity(staging, invalidState);
    const current = this.find(operationId);
    if (current === null || current.state !== 'VERIFYING') return false;
    const recorded = current.stagingIdentityScj1;
    if (recorded !== null) {
      const createdIdentity = parsePortableFileIdentity(recorded, invalidState);
      if (createdIdentity.dev !== finalIdentity.dev || createdIdentity.ino !== finalIdentity.ino) return false;
    }
    return (
      this.db.run(
        `UPDATE dl_portable_archive_operations
       SET state = 'PUBLISH_INTENT', staging_identity_scj1 = ?, expected_sha256 = ?, expected_bytes = ?, updated_at_ms = max(updated_at_ms, ?)
       WHERE operation_id = ? AND state = 'VERIFYING'
          AND target_parent_identity_scj1 = ? AND target_leaf_name = ? AND target_path_token = ?
          AND staging_identity_scj1 IS ? AND expected_sha256 IS NULL AND expected_bytes IS NULL`,
        staging,
        intent.expectedSha256,
        intent.expectedBytes,
        nowMs,
        operationId,
        parent,
        intent.targetLeafName,
        intent.targetPathToken,
        recorded,
      ).changes === 1
    );
  }

  beginPublishing(operationId: string, nowMs: number): boolean {
    return this.transition(operationId, 'PUBLISH_INTENT', 'PUBLISHING', nowMs);
  }

  recordPublishedFile(operationId: string, published: PortableArchivePublishedFile, nowMs: number): boolean {
    const identity = exactBinary(published.publishedIdentityScj1, 16 * 1024);
    if (!validSha256(published.publishedSha256) || !validNonnegative(published.publishedBytes) || !validNonnegative(nowMs)) invalidState();
    parsePortableFileIdentity(identity, invalidState);
    return (
      this.db.run(
        `UPDATE dl_portable_archive_operations
       SET published_identity_scj1 = ?, published_sha256 = ?, published_bytes = ?, updated_at_ms = max(updated_at_ms, ?)
       WHERE operation_id = ? AND state = 'PUBLISHING'
         AND published_identity_scj1 IS NULL AND published_sha256 IS NULL AND published_bytes IS NULL
         AND expected_sha256 = ? AND expected_bytes = ?`,
        identity,
        published.publishedSha256,
        published.publishedBytes,
        nowMs,
        operationId,
        published.publishedSha256,
        published.publishedBytes,
      ).changes === 1
    );
  }

  updateProgress(input: { operationId: string; state: 'ENCRYPTING' | 'VERIFYING'; completedItems: number; completedBytes: number; nowMs: number }): boolean {
    if (!validNonnegative(input.completedItems) || !validNonnegative(input.completedBytes) || !validNonnegative(input.nowMs)) invalidState();
    return (
      this.db.run(
        `UPDATE dl_portable_archive_operations
       SET completed_items = ?, completed_bytes = ?, updated_at_ms = max(updated_at_ms, ?)
       WHERE operation_id = ? AND state = ?
         AND completed_items <= ? AND completed_bytes <= ?
         AND ? <= total_items AND ? <= total_bytes`,
        input.completedItems,
        input.completedBytes,
        input.nowMs,
        input.operationId,
        input.state,
        input.completedItems,
        input.completedBytes,
        input.completedItems,
        input.completedBytes,
      ).changes === 1
    );
  }

  complete(operationId: string, nowMs: number): boolean {
    if (!validNonnegative(nowMs)) invalidState();
    return this.db.transaction(() => {
      const operation = this.find(operationId);
      if (
        operation === null ||
        (operation.state !== 'PUBLISHING' && operation.state !== 'CLEANUP_PENDING') ||
        operation.publishedFile === null ||
        operation.cleanupState !== 'RELEASED'
      )
        return false;
      return this.updateOperation(
        operationId,
        operation.state,
        'COMPLETED',
        nowMs,
        'completed_at_ms = max(updated_at_ms, ?), completed_items = total_items, completed_bytes = total_bytes',
        [nowMs],
      );
    });
  }

  cancel(operationId: string, nowMs: number): boolean {
    return this.terminalTransition(operationId, 'CANCELLED', null, nowMs);
  }

  expire(operationId: string, nowMs: number): boolean {
    if (!validNonnegative(nowMs)) invalidState();
    const operation = this.find(operationId);
    if (operation?.state !== 'CUT_READY' || nowMs < operation.expiresAtMs) return false;
    return this.transition(operationId, 'CUT_READY', 'EXPIRED', nowMs, 'completed_at_ms = max(updated_at_ms, ?)', nowMs);
  }

  markCleanupPending(operationId: string, nowMs: number): boolean {
    if (!validNonnegative(nowMs)) invalidState();
    const operation = this.find(operationId);
    if (operation === null || operation.cleanupState === 'RELEASED') return false;
    if (operation.state === 'CLEANUP_PENDING') {
      return operation.cleanupState === 'CLEANUP_PENDING' && operation.publishedFile !== null;
    }
    if (operation.state === 'PUBLISHING') {
      if (operation.publishedFile === null) return false;
      return this.updateOperation(operationId, 'PUBLISHING', 'CLEANUP_PENDING', nowMs, `cleanup_state = 'CLEANUP_PENDING'`, []);
    }
    if (operation.state === 'CANCELLED' || operation.state === 'FAILED' || operation.state === 'EXPIRED') {
      return this.updateOperation(operationId, operation.state, operation.state, nowMs, `cleanup_state = 'CLEANUP_PENDING'`, []);
    }
    return false;
  }

  markResourcesReleased(operationId: string, nowMs: number): boolean {
    if (!validNonnegative(nowMs)) invalidState();
    return this.db.transaction(() => {
      const operation = this.find(operationId);
      if (
        operation === null ||
        operation.cleanupState === 'RELEASED' ||
        (operation.state === 'PUBLISHING' && operation.publishedFile === null) ||
        (operation.state !== 'PUBLISHING' &&
          operation.state !== 'CLEANUP_PENDING' &&
          operation.state !== 'CANCELLED' &&
          operation.state !== 'FAILED' &&
          operation.state !== 'EXPIRED')
      )
        return false;
      this.db.run('DELETE FROM dl_portable_content_pins WHERE operation_id = ?', operationId);
      return this.updateOperation(operationId, operation.state, operation.state, nowMs, `cleanup_state = 'RELEASED'`, []);
    });
  }

  fail(operationId: string, reasonCode: string, nowMs: number): boolean {
    if (!/^[A-Z0-9_]{1,128}$/u.test(reasonCode) || !validNonnegative(nowMs)) invalidState();
    return this.terminalTransition(operationId, 'FAILED', reasonCode, nowMs);
  }

  private transition(
    operationId: string,
    expected: PortableArchiveOperationState,
    next: PortableArchiveOperationState,
    nowMs: number,
    assignment = '',
    ...values: readonly (string | number | Buffer)[]
  ): boolean {
    if (!validNonnegative(nowMs) || !allowsPortableArchiveTransition(expected, next)) invalidState();
    return this.updateOperation(operationId, expected, next, nowMs, assignment, values);
  }

  private terminalTransition(
    operationId: string,
    next: Extract<PortableArchiveOperationState, 'CANCELLED' | 'FAILED'>,
    reasonCode: string | null,
    nowMs: number,
  ): boolean {
    if (!validNonnegative(nowMs)) invalidState();
    const current = this.find(operationId);
    if (current === null || !allowsPortableArchiveTransition(current.state, next)) return false;
    const assignment = next === 'FAILED' ? 'failure_reason = ?, completed_at_ms = max(updated_at_ms, ?)' : 'completed_at_ms = max(updated_at_ms, ?)';
    const values: readonly (string | number | Buffer)[] = next === 'FAILED' ? [reasonCode as string, nowMs] : [nowMs];
    return this.updateOperation(operationId, current.state, next, nowMs, assignment, values);
  }

  private updateOperation(
    operationId: string,
    expected: PortableArchiveOperationState,
    next: PortableArchiveOperationState,
    nowMs: number,
    assignment = '',
    values: readonly (string | number | Buffer)[] = [],
  ): boolean {
    if (!validNonnegative(nowMs)) invalidState();
    const columns = assignment === '' ? '' : `, ${assignment}`;
    const result = this.db.run(
      `UPDATE dl_portable_archive_operations
       SET state = ?${columns}, updated_at_ms = max(updated_at_ms, ?)
       WHERE operation_id = ? AND state = ?`,
      next,
      ...values,
      nowMs,
      operationId,
      expected,
    );
    return result.changes === 1;
  }
}

/** A restored SAPBK02 never carries the external scratch files owned by these rows. */
export function discardRestoredPortableArchiveOperations(db: SqliteDatabase): void {
  db.run('DELETE FROM dl_portable_archive_operations');
}
