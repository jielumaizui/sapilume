import type { SqliteDatabase } from './database.js';
import { openTransientScratchDatabase } from '../../composition/database-platform-policy.js';
import { PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../../modules/data-lifecycle/portable-archive-limits.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../../support/canonical-json.js';
import { cleanupAndRethrow } from '../../support/resource-cleanup.js';
import type { PortableArchiveRelationshipIndex } from '../../composition/portable-archive-semantic.js';
import { MAX_PORTABLE_CAPABILITY_PROVENANCE_BYTES } from '../../composition/portable-capability-source-semantic.js';

const MAX_KIND_BYTES = 128;
const MAX_KEY_BYTES = 1024;
const MAX_DEFAULT_VALUE_BYTES = 4 * 1024;
const MAX_ENTRIES = PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS;
const MAX_DATABASE_BYTES = 4 * 1024 * 1024 * 1024;

interface RelationRow {
  readonly relation_key: string;
  readonly value_scj1: Buffer;
}

/**
 * Bounded, operation-owned relation storage for SAPPA01 semantic validation.
 * It is derived only from the current archive stream, has no migration or
 * product schema, and is discarded with the operation scratch leaf. Every
 * stored relation is a bounded identifier/reference tuple; full owner-record
 * bodies and content never enter this index.
 */
export class SqlitePortableArchiveRelationshipIndex implements PortableArchiveRelationshipIndex {
  private closed = false;
  private entryCount = 0;

  private constructor(
    private readonly database: SqliteDatabase,
    private readonly fail: () => never,
  ) {
    database.exec(`
        CREATE TABLE portable_archive_relationship_index (
          relation_kind TEXT NOT NULL,
          relation_key TEXT NOT NULL,
          value_scj1 BLOB NOT NULL,
          PRIMARY KEY (relation_kind, relation_key)
        ) WITHOUT ROWID
      `);
  }

  static open(
    input: { readonly path: string; readonly busyTimeoutMs: number; readonly fail: () => never },
    openDatabase: typeof openTransientScratchDatabase = openTransientScratchDatabase,
  ): SqlitePortableArchiveRelationshipIndex {
    let database: SqliteDatabase;
    try {
      database = openDatabase({
        filePath: input.path,
        busyTimeoutMs: input.busyTimeoutMs,
        maximumBytes: MAX_DATABASE_BYTES,
      });
    } catch {
      return input.fail();
    }
    try {
      return new SqlitePortableArchiveRelationshipIndex(database, input.fail);
    } catch (error) {
      cleanupAndRethrow(error, 'portable relationship index initialization and database cleanup both failed', [() => database.close()]);
    }
  }

  put(kind: string, key: string, value: unknown): void {
    this.assertOpen();
    if (this.entryCount >= MAX_ENTRIES) this.fail();
    const bytes = this.valueBytes(kind, key, value);
    try {
      if (
        this.database.run(
          `INSERT INTO portable_archive_relationship_index (relation_kind, relation_key, value_scj1)
         VALUES (?, ?, ?)`,
          kind,
          key,
          bytes,
        ).changes !== 1
      )
        this.fail();
      this.entryCount += 1;
    } catch {
      this.fail();
    } finally {
      bytes.fill(0);
    }
  }

  get(kind: string, key: string): unknown | undefined {
    this.assertOpen();
    this.assertKey(kind, key);
    try {
      const row = this.database.get<Pick<RelationRow, 'value_scj1'>>(
        `SELECT value_scj1 FROM portable_archive_relationship_index
         WHERE relation_kind = ? AND relation_key = ?`,
        kind,
        key,
      );
      return row === undefined ? undefined : this.parse(kind, row.value_scj1);
    } catch {
      return this.fail();
    }
  }

  replace(kind: string, key: string, value: unknown): void {
    this.assertOpen();
    const bytes = this.valueBytes(kind, key, value);
    try {
      if (
        this.database.run(
          `UPDATE portable_archive_relationship_index
         SET value_scj1 = ? WHERE relation_kind = ? AND relation_key = ?`,
          bytes,
          kind,
          key,
        ).changes !== 1
      )
        this.fail();
    } catch {
      this.fail();
    } finally {
      bytes.fill(0);
    }
  }

  *entries(kind: string): Iterable<readonly [key: string, value: unknown]> {
    this.assertOpen();
    this.assertKey(kind, 'entries');
    try {
      for (const row of this.database.iterate<RelationRow>(
        `SELECT relation_key, value_scj1 FROM portable_archive_relationship_index
         WHERE relation_kind = ? ORDER BY relation_key COLLATE BINARY ASC`,
        kind,
      )) {
        yield [row.relation_key, this.parse(kind, row.value_scj1)];
      }
    } catch {
      this.fail();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  private assertOpen(): void {
    if (this.closed) this.fail();
  }

  private assertKey(kind: string, key: string): void {
    if (
      Buffer.byteLength(kind, 'utf8') < 1 ||
      Buffer.byteLength(kind, 'utf8') > MAX_KIND_BYTES ||
      Buffer.byteLength(key, 'utf8') < 1 ||
      Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES
    )
      this.fail();
  }

  private valueBytes(kind: string, key: string, value: unknown): Buffer {
    this.assertKey(kind, key);
    try {
      const bytes = Buffer.from(canonicalJsonScj1(value), 'utf8');
      if (bytes.length === 0 || bytes.length > this.valueLimit(kind)) this.fail();
      return bytes;
    } catch {
      return this.fail();
    }
  }

  private valueLimit(kind: string): number {
    return kind === 'capability-sources' ? MAX_PORTABLE_CAPABILITY_PROVENANCE_BYTES : MAX_DEFAULT_VALUE_BYTES;
  }

  private parse(kind: string, bytes: Buffer): unknown {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > this.valueLimit(kind)) this.fail();
    try {
      return parseCanonicalJsonScj1(bytes, this.fail);
    } catch {
      return this.fail();
    }
  }
}
