import { createHash } from 'node:crypto';

import type { PortableContentRestoreWritePort, PortableOwnerRestoreRecord, PortableOwnerRestoreWritePort } from '../../composition/portable-owner-records.js';
import { FILE_MAX_SIZE_MIB_MAX } from '../../modules/source-evidence/source-evidence-contract.js';
import type { SqliteDatabase } from './database.js';

interface PendingContent {
  readonly contentId: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly createdAtMs: number;
}

const RESTORABLE_CONTENT_MAX_BYTES = FILE_MAX_SIZE_MIB_MAX * 1024 * 1024;

function lengthPrefixed(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  const encoded = Buffer.allocUnsafe(4 + bytes.length);
  encoded.writeUInt32BE(bytes.length, 0);
  bytes.copy(encoded, 4);
  bytes.fill(0);
  return encoded;
}

export function portableSourceStableOriginKey(sourceKind: string, alias: string, sourceId: string): Buffer {
  const fields = [sourceKind, alias, sourceId].map(lengthPrefixed);
  try {
    const hash = createHash('sha256').update(Buffer.from('sapilume-portable-source/v1\0', 'ascii'));
    for (const field of fields) hash.update(field);
    return hash.digest();
  } finally {
    for (const field of fields) field.fill(0);
  }
}

export class SqliteSourceEvidencePortableRestoreRepository implements PortableOwnerRestoreWritePort, PortableContentRestoreWritePort {
  readonly ownerId = 'source-evidence' as const;
  private readonly pendingContent = new Map<string, PendingContent>();
  private activeContent: {
    metadata: PendingContent;
    bytes: Buffer;
    offset: number;
    hash: ReturnType<typeof createHash>;
  } | null = null;

  constructor(private readonly database: SqliteDatabase) {}

  writeRecord(record: PortableOwnerRestoreRecord): void {
    const body = record.body;
    switch (record.recordType) {
      case 'CONTENT_META': {
        const metadata: PendingContent = {
          contentId: body.contentId as string,
          byteLength: body.byteLength as number,
          sha256: body.sha256 as string,
          createdAtMs: body.createdAtMs as number,
        };
        if (body.hasPayload === true) {
          if (this.pendingContent.has(metadata.contentId)) throw new Error('PORTABLE_CONTENT_DUPLICATE');
          this.pendingContent.set(metadata.contentId, metadata);
        } else {
          this.database.run(
            `
            INSERT INTO se_content_objects (content_id, sha256, byte_length, payload, created_at_ms, removed_at_ms)
            VALUES (?, ?, ?, NULL, ?, ?)
          `,
            metadata.contentId,
            metadata.sha256,
            metadata.byteLength,
            metadata.createdAtMs,
            body.removedAtMs as number,
          );
        }
        return;
      }
      case 'PORTABLE_ORIGIN':
        this.database.run(
          `
          INSERT INTO se_portable_origins (
            portable_origin_id, origin_class, source_kind, agent_type, surface,
            reader_version, capture_origin, fidelity, exported_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
          body.originAlias as string,
          body.originClass as string,
          body.sourceKind as string | null,
          body.agentType as string | null,
          body.surface as string | null,
          body.readerVersion as number | null,
          body.captureOrigin as string | null,
          body.fidelity as string,
          0,
        );
        return;
      case 'SOURCE': {
        const alias = body.originAlias as string;
        this.database.run(
          `
          INSERT INTO se_sources (
            source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
            connector_installation_id, native_session_id, portable_origin_id,
            source_generation, lifecycle_state, created_at_ms
          ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)
        `,
          body.sourceId as string,
          body.userId as string,
          body.sourceKind as string,
          portableSourceStableOriginKey(body.sourceKind as string, alias, body.sourceId as string),
          alias,
          body.sourceGeneration as number,
          body.lifecycleState as string,
          body.createdAtMs as number,
        );
        if (body.sourceKind === 'CAPABILITY_OUTPUT') {
          const provenance = body.capabilityProvenance as { methodVersion: string; methodDigest: string; inputRefs: unknown };
          this.database.run(
            'INSERT INTO se_portable_capability_outputs (source_id, method_version, method_digest, input_refs_json) VALUES (?, ?, ?, ?)',
            body.sourceId as string,
            provenance.methodVersion,
            provenance.methodDigest,
            JSON.stringify(provenance.inputRefs),
          );
        }
        if (body.sourceKind === 'WEB') {
          const web = body.webProvenance as Record<string, unknown>;
          this.database.run(
            `INSERT INTO se_portable_web_sources (
               source_id, canonical_url, retrieved_at_ms, published_at_ms,
               author, publisher, content_sha256, expires_at_ms, provenance_group_key
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            body.sourceId as string,
            web.canonicalUrl as string,
            web.retrievedAtMs as number,
            web.publishedAtMs as number | null,
            web.author as string | null,
            web.publisher as string | null,
            web.contentSha256 as string,
            web.expiresAtMs as number,
            web.provenanceGroupKey as string,
          );
        }
        return;
      }
      case 'SOURCE_REVISION':
        this.database.run(
          `
          INSERT INTO se_source_revisions (
            source_revision_id, source_id, parent_source_revision_id, revision_seq,
            revision_kind, completeness, content_id, cwd_hint, native_turn_id,
            portable_origin_id, permission_generation_observed, deletion_generation_observed,
            occurred_at_ms, captured_at_ms, committed_at_ms, origin
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 0, ?, ?, ?, ?, 'PORTABLE_RESTORE')
        `,
          body.sourceRevisionId as string,
          body.sourceId as string,
          body.parentSourceRevisionId as string | null,
          body.revisionSeq as number,
          body.revisionKind as string,
          body.completeness as string,
          body.contentId as string | null,
          body.originAlias as string,
          body.deletionGenerationObserved as number,
          body.occurredAtMs as number | null,
          body.capturedAtMs as number | null,
          body.committedAtMs as number,
        );
        return;
      case 'REPRESENTATION':
        this.database.run(
          `
          INSERT INTO se_source_representations (
            representation_id, source_revision_id, parser_id, parser_version, input_byte_length,
            input_sha256, output_content_object_id, output_sha256, warnings_json, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
          body.representationId as string,
          body.sourceRevisionId as string,
          body.parserId as string,
          body.parserVersion as number,
          body.inputByteLength as number,
          body.inputSha256 as string,
          body.outputContentId as string,
          body.outputSha256 as string,
          body.warningsJsonUtf8 as string,
          body.createdAtMs as number,
        );
        return;
      case 'EVIDENCE':
        this.database.run(
          `
          INSERT INTO se_evidence (
            evidence_id, source_revision_id, role, fragment_ordinal,
            agent_registration_id, portable_origin_id, created_at_ms
          ) VALUES (?, ?, ?, ?, NULL, ?, ?)
        `,
          body.evidenceId as string,
          body.sourceRevisionId as string,
          body.role as string,
          body.fragmentOrdinal as number,
          body.originAlias as string,
          body.createdAtMs as number,
        );
        return;
      case 'EVIDENCE_SPAN':
        this.database.run(
          `
          INSERT INTO se_evidence_spans (
            evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
            quote_sha256, line_start, line_end, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
          body.evidenceSpanId as string,
          body.evidenceId as string,
          body.startUtf8Byte as number,
          body.endUtf8Byte as number,
          body.quoteSha256 as string,
          body.lineStart as number | null,
          body.lineEnd as number | null,
          body.createdAtMs as number,
        );
        return;
      case 'FOLDER':
        this.database.run(
          `
          INSERT INTO se_source_folders (
            folder_id, parent_folder_id, display_name, folder_revision, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?)
        `,
          body.folderId as string,
          body.parentFolderId as string | null,
          body.displayName as string,
          body.folderRevision as number,
          body.createdAtMs as number,
          body.updatedAtMs as number,
        );
        return;
      case 'ORGANIZATION':
        this.database.run(
          `
          INSERT INTO se_source_organizations (
            source_id, display_name, folder_id, observed_path_hint, organization_revision, updated_at_ms
          ) VALUES (?, ?, ?, NULL, ?, ?)
        `,
          body.sourceId as string,
          body.displayName as string | null,
          body.folderId as string | null,
          body.organizationRevision as number,
          body.updatedAtMs as number,
        );
        return;
      default:
        throw new Error('PORTABLE_SOURCE_EVIDENCE_RECORD_UNSUPPORTED');
    }
  }

  beginContent(contentId: string, byteLength: number, sha256: string): void {
    const metadata = this.pendingContent.get(contentId);
    if (
      this.activeContent !== null ||
      metadata === undefined ||
      byteLength > RESTORABLE_CONTENT_MAX_BYTES ||
      metadata.byteLength !== byteLength ||
      metadata.sha256 !== sha256
    ) {
      throw new Error('PORTABLE_CONTENT_BEGIN_INVALID');
    }
    this.activeContent = { metadata, bytes: Buffer.allocUnsafe(byteLength), offset: 0, hash: createHash('sha256') };
  }

  writeContent(chunk: Uint8Array): void {
    const active = this.activeContent;
    if (active === null || chunk.byteLength > active.bytes.length - active.offset) throw new Error('PORTABLE_CONTENT_WRITE_INVALID');
    active.bytes.set(chunk, active.offset);
    active.hash.update(chunk);
    active.offset += chunk.byteLength;
  }

  finishContent(): void {
    const active = this.activeContent;
    if (active === null || active.offset !== active.bytes.length || active.hash.digest('hex') !== active.metadata.sha256) {
      throw new Error('PORTABLE_CONTENT_FINISH_INVALID');
    }
    try {
      this.database.run(
        `
        INSERT INTO se_content_objects (content_id, sha256, byte_length, payload, created_at_ms, removed_at_ms)
        VALUES (?, ?, ?, ?, ?, NULL)
      `,
        active.metadata.contentId,
        active.metadata.sha256,
        active.metadata.byteLength,
        active.bytes,
        active.metadata.createdAtMs,
      );
      this.pendingContent.delete(active.metadata.contentId);
    } finally {
      active.bytes.fill(0);
      this.activeContent = null;
    }
  }

  finalize(cutCreatedAtMs: number): void {
    if (this.activeContent !== null || this.pendingContent.size !== 0) throw new Error('PORTABLE_CONTENT_INCOMPLETE');
    if (!Number.isSafeInteger(cutCreatedAtMs) || cutCreatedAtMs < 0) throw new Error('PORTABLE_ARCHIVE_CUT_INVALID');
    this.database.run('UPDATE se_portable_origins SET exported_at_ms = ?', cutCreatedAtMs);
  }
}
