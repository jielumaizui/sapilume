import type { SqliteRunResult, SqliteValue } from '../adapters/sqlite/database.js';
import type { CognitionTargetSpanRef } from '../modules/cognition/cognition-contract.js';
import type { CognitionCommitInsert } from '../modules/cognition/cognition-persistence-contract.js';

export interface CognitionFixtureDatabase {
  run(sql: string, ...parameters: SqliteValue[]): SqliteRunResult;
  transaction<T>(operation: () => T): T;
}

export interface CognitionFixtureRepository {
  insertCognitionWithFirstRevision(record: CognitionCommitInsert): void;
}

export interface CognitionFixtureRecord {
  readonly cognitionId: string;
  readonly statement: string;
  readonly revisionId?: string | undefined;
  readonly basisSpanRefs?: readonly CognitionTargetSpanRef[] | undefined;
  readonly createdAtMs?: number | undefined;
}

export function seedCognitionFixtures(input: {
  readonly database: CognitionFixtureDatabase;
  readonly repository: CognitionFixtureRepository;
  readonly cognitions: readonly CognitionFixtureRecord[];
}): void;

export function seedCognitionFixture(
  input: CognitionFixtureRecord & {
    readonly database: CognitionFixtureDatabase;
    readonly repository: CognitionFixtureRepository;
  },
): void;
