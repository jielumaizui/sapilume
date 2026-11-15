import { randomUUID } from 'node:crypto';
import type { SourceFolderRecord, SourceKind, SourceOrganizationRecord, SourceRecord } from '../../modules/source-evidence/source-evidence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { SqliteDatabase } from './database.js';
import {
  type SourceFolderRow,
  type SourceOrganizationRow,
  type SourceRow,
  sourceFolderFromRow,
  sourceFromRow,
  sourceOrganizationFromRow,
} from './source-evidence-row-codec.js';
import { SOURCE_COLUMNS } from './source-evidence-sql.js';

/** Source identity and mutable organization persistence, with ReadModelStore change receipts. */
export abstract class SqliteSourceOrganizationRepository {
  constructor(
    protected readonly db: SqliteDatabase,
    protected readonly readModels: ReadModelStore,
  ) {}

  sourceMutationWatermark(): number {
    const row = this.db.get<{ latest: number }>(
      `SELECT latest_written_owner_watermark AS latest
       FROM app_projection_watermarks WHERE projection_kind = 'SOURCES'`,
    );
    if (row === undefined || !Number.isSafeInteger(row.latest) || row.latest < 0) {
      throw new SourceEvidenceStateCorrupt();
    }
    return row.latest;
  }

  findSourceByStableOrigin(input: { userId: string; sourceKind: Exclude<SourceKind, 'AGENT_CONVERSATION'>; stableOriginKey: Buffer }): SourceRecord | null {
    return sourceFromRow(
      this.db.get<SourceRow>(
        `SELECT ${SOURCE_COLUMNS} FROM se_sources
       WHERE user_id = ? AND source_kind = ? AND stable_origin_key = ?`,
        input.userId,
        input.sourceKind,
        input.stableOriginKey,
      ),
    );
  }

  findSourceById(sourceId: string): SourceRecord | null {
    return sourceFromRow(this.db.get<SourceRow>(`SELECT ${SOURCE_COLUMNS} FROM se_sources WHERE source_id = ?`, sourceId));
  }

  insertSource(input: {
    sourceId?: string;
    conversationCaptureGeneration: number;
    userId: string;
    sourceKind: SourceKind;
    stableOriginKey: Buffer;
    originAgentId: string | null;
    connectorInstallationId: string | null;
    nativeSessionId: string | null;
    organization: {
      displayName: string | null;
      observedPathHint: string | null;
    };
  }): SourceRecord {
    const sourceId = input.sourceId ?? randomUUID();
    const createdAtMs = Date.now();
    if (
      this.db.run(
        `INSERT INTO se_sources (
         source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
         connector_installation_id, native_session_id, conversation_capture_generation, source_generation,
         lifecycle_state, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'ACTIVE', ?)`,
        sourceId,
        input.userId,
        input.sourceKind,
        input.stableOriginKey,
        input.originAgentId,
        input.connectorInstallationId,
        input.nativeSessionId,
        input.conversationCaptureGeneration,
        createdAtMs,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
    if (
      this.db.run(
        `INSERT INTO se_source_organizations (
         source_id, display_name, folder_id, observed_path_hint,
         organization_revision, updated_at_ms
       ) VALUES (?, ?, NULL, ?, 1, ?)`,
        sourceId,
        input.organization.displayName,
        input.organization.observedPathHint,
        createdAtMs,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
    const created = this.findSourceById(sourceId);
    if (created === null) throw new SourceEvidenceStateCorrupt();
    return created;
  }

  findSourceOrganization(sourceId: string): SourceOrganizationRecord | null {
    return sourceOrganizationFromRow(
      this.db.get<SourceOrganizationRow>(
        `SELECT source_id, display_name, folder_id, observed_path_hint,
              organization_revision, updated_at_ms
       FROM se_source_organizations WHERE source_id = ?`,
        sourceId,
      ),
    );
  }

  saveSourceOrganization(input: {
    sourceId: string;
    displayName: string | null;
    folderId: string | null;
    observedPathHint: string | null;
    expectedOrganizationRevision: number;
  }): SourceOrganizationRecord | null {
    const now = Date.now();
    const changed = this.db.run(
      `UPDATE se_source_organizations
       SET display_name = ?, folder_id = ?, observed_path_hint = ?,
           organization_revision = organization_revision + 1, updated_at_ms = ?
       WHERE source_id = ? AND organization_revision = ?`,
      input.displayName,
      input.folderId,
      input.observedPathHint,
      now,
      input.sourceId,
      input.expectedOrganizationRevision,
    ).changes;
    if (changed !== 1) return null;
    this.recordSourceChange(input.sourceId, now, 0);
    return this.findSourceOrganization(input.sourceId);
  }

  findSourceFolder(folderId: string): SourceFolderRecord | null {
    return sourceFolderFromRow(
      this.db.get<SourceFolderRow>(
        `SELECT folder_id, parent_folder_id, display_name, folder_revision,
              created_at_ms, updated_at_ms
       FROM se_source_folders WHERE folder_id = ?`,
        folderId,
      ),
    );
  }

  listSourceFolders(): SourceFolderRecord[] {
    return this.db
      .all<SourceFolderRow>(
        `SELECT folder_id, parent_folder_id, display_name, folder_revision,
              created_at_ms, updated_at_ms
       FROM se_source_folders ORDER BY folder_id`,
      )
      .map((row) => sourceFolderFromRow(row)!);
  }

  insertSourceFolder(input: { parentFolderId: string | null; displayName: string; createdAtMs: number }): SourceFolderRecord {
    const folderId = randomUUID();
    this.db.run(
      `INSERT INTO se_source_folders (
         folder_id, parent_folder_id, display_name, folder_revision, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, 1, ?, ?)`,
      folderId,
      input.parentFolderId,
      input.displayName,
      input.createdAtMs,
      input.createdAtMs,
    );
    const folder = this.findSourceFolder(folderId);
    if (folder === null) throw new SourceEvidenceStateCorrupt();
    return folder;
  }

  updateSourceFolder(input: {
    folderId: string;
    parentFolderId: string | null;
    displayName: string;
    expectedFolderRevision: number;
    updatedAtMs: number;
  }): SourceFolderRecord | null {
    const affectedSourceIds = this.sourceIdsInFolderTree(input.folderId);
    const changed = this.db.run(
      `UPDATE se_source_folders
       SET parent_folder_id = ?, display_name = ?, folder_revision = folder_revision + 1,
           updated_at_ms = ?
       WHERE folder_id = ? AND folder_revision = ?`,
      input.parentFolderId,
      input.displayName,
      input.updatedAtMs,
      input.folderId,
      input.expectedFolderRevision,
    ).changes;
    if (changed === 1) this.recordSourceChanges(affectedSourceIds, input.updatedAtMs, 0);
    return changed === 1 ? this.findSourceFolder(input.folderId) : null;
  }

  deleteSourceFolder(input: {
    folderId: string;
    expectedFolderRevision: number;
    parentFolderId: string | null;
    updatedAtMs: number;
  }): SourceFolderRecord[] | null {
    const current = this.findSourceFolder(input.folderId);
    if (current?.folderRevision !== input.expectedFolderRevision) return null;
    const affectedSourceIds = this.sourceIdsInFolderTree(input.folderId);
    const reparentedFolders = this.db
      .all<SourceFolderRow>(
        `UPDATE se_source_folders
        SET parent_folder_id = ?, folder_revision = folder_revision + 1, updated_at_ms = ?
        WHERE parent_folder_id = ?
        RETURNING folder_id, parent_folder_id, display_name, folder_revision,
                  created_at_ms, updated_at_ms`,
        input.parentFolderId,
        input.updatedAtMs,
        input.folderId,
      )
      .map((row) => sourceFolderFromRow(row)!);
    this.db.run(
      `UPDATE se_source_organizations
       SET folder_id = ?, organization_revision = organization_revision + 1, updated_at_ms = ?
       WHERE folder_id = ?`,
      input.parentFolderId,
      input.updatedAtMs,
      input.folderId,
    );
    const deleted =
      this.db.run(`DELETE FROM se_source_folders WHERE folder_id = ? AND folder_revision = ?`, input.folderId, input.expectedFolderRevision).changes === 1;
    if (!deleted) return null;
    this.recordSourceChanges(affectedSourceIds, input.updatedAtMs, 0);
    return reparentedFolders;
  }

  protected recordSourceChange(sourceId: string, createdAtMs: number, summaryDelta: number): void {
    this.recordSourceChanges([sourceId], createdAtMs, summaryDelta);
  }

  private sourceIdsInFolderTree(folderId: string): readonly string[] {
    return this.db
      .all<{ source_id: string }>(
        `WITH RECURSIVE descendants(folder_id) AS (
         SELECT ? UNION
         SELECT folder.folder_id FROM se_source_folders AS folder
         JOIN descendants AS parent ON folder.parent_folder_id = parent.folder_id
       )
       SELECT organization.source_id FROM se_source_organizations AS organization
       JOIN descendants ON descendants.folder_id = organization.folder_id
       ORDER BY organization.source_id`,
        folderId,
      )
      .map(({ source_id: sourceId }) => sourceId);
  }

  private recordSourceChanges(sourceIds: readonly string[], createdAtMs: number, summaryDelta: number): void {
    const changes = sourceIds.map(
      (sourceId) =>
        ({
          space: 'sources',
          ownerKind: 'SOURCE',
          ownerObjectId: sourceId,
          dueAtMs: createdAtMs,
          createdAtMs,
          summaryDelta,
        }) as const,
    );
    this.readModels.recordOwnerChanges(changes);
  }
}
