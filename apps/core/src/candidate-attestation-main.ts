import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { SqliteValue } from './adapters/sqlite/database.js';
import { previewRuntimeMigrations, type RuntimeMigrationDatabase, runMigrations, validatedRuntimeSchemaVersion } from './adapters/sqlite/migrations.js';
import { parseArtifactPathV1 } from './composition/artifact-path-v1.js';
import { nativeExecutableArtifactPaths } from './composition/native-executable-artifact-paths.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from './support/canonical-json.js';
import { productionResourceCleanupPolicy } from './support/resource-cleanup.js';

const invalid = (detail: string): Error => new Error(`CANDIDATE_ATTESTATION_INVALID: ${detail}`);
const sha256 = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');
const SHA256 = /^[0-9a-f]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function migrationDatabase(database: DatabaseSync): RuntimeMigrationDatabase {
  return {
    all: <T>(sql: string, ...parameters: SqliteValue[]) => database.prepare(sql).all(...parameters) as T[],
    get: <T>(sql: string, ...parameters: SqliteValue[]) => database.prepare(sql).get(...parameters) as T | undefined,
    run(sql, ...parameters) {
      const result = database.prepare(sql).run(...parameters);
      return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
    },
    exec: (sql) => database.exec(sql),
    transaction(operation) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const result = operation();
        database.exec('COMMIT');
        return result;
      } catch (error) {
        return productionResourceCleanupPolicy.rethrow(error, 'candidate migration failed and rollback failed', [() => database.exec('ROLLBACK')]);
      }
    },
    pragmaValue: <T>(name: string) => Object.values(database.prepare(`PRAGMA ${name}`).get() ?? {})[0] as T,
    setForeignKeyEnforcement(enabled) {
      database.exec(`PRAGMA foreign_keys = ${enabled ? 'ON' : 'OFF'}`);
      if (database.prepare('PRAGMA foreign_keys').get()?.['foreign_keys'] !== (enabled ? 1 : 0)) throw invalid('migration foreign key mode');
    },
    enableWriteAheadLog() {
      const mode = database.prepare('PRAGMA journal_mode = WAL').get()?.['journal_mode'];
      database.exec('PRAGMA synchronous = FULL');
      if (mode !== 'wal' || database.prepare('PRAGMA synchronous').get()?.['synchronous'] !== 2) throw invalid('migration durability mode');
    },
  };
}

function openCandidateBootstrapRegularFile(path: string): number {
  // The trusted parent has already inventoried the owner-only candidate root
  // through the native no-follow owner. This sandboxed candidate must not gain
  // --allow-addons merely to attest itself, because that would also allow every
  // package-supplied native addon.
  return openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
}

const ARGUMENTS = [
  'phase',
  'candidate-data-root',
  'operation-id',
  'pair-id',
  'executable-generation-id',
  'data-generation-id',
  'active-pair-binding-id',
  'executable-root-identity',
  'data-dir-identity',
  'package-digest',
  'build-identity',
  'migration-plan-digest',
  'platform',
  'arch',
  'entrypoint-relative',
  'entrypoint-digest',
  'candidate-attestation-entrypoint-relative',
  'candidate-attestation-entrypoint-digest',
  'ui-root-relative',
  'executable-inventory-digest',
  'stable-launcher-contract-version',
  'schema-family',
  'schema-version',
  'restore-epoch',
  'challenge',
] as const;
type ArgumentName = (typeof ARGUMENTS)[number];

function argumentsExact(argv: readonly string[]): Readonly<Record<ArgumentName, string>> {
  if (argv.length !== ARGUMENTS.length * 2) throw invalid('argv field count');
  const values = {} as Record<ArgumentName, string>;
  for (let index = 0; index < ARGUMENTS.length; index += 1) {
    const name = ARGUMENTS[index]!;
    if (argv[index * 2] !== `--${name}` || argv[index * 2 + 1] === undefined) throw invalid(`argv field ${name}`);
    values[name] = argv[index * 2 + 1]!;
  }
  return Object.freeze(values);
}

function integer(value: string, name: string): number {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) throw invalid(name);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw invalid(name);
  return parsed;
}

function artifactPath(value: string): {
  readonly path: string;
  readonly key: string;
  readonly components: readonly string[];
} {
  const parsed = parseArtifactPathV1(value, invalid);
  return Object.freeze({ path: parsed.path, key: parsed.pathComparisonKey, components: parsed.components });
}

function rootIdentity(path: string, platform: 'darwin' | 'win32'): Readonly<Record<string, string>> {
  const link = lstatSync(path, { bigint: true });
  const canonical = realpathSync.native(path);
  const found = statSync(canonical, { bigint: true });
  if (!link.isDirectory() || link.isSymbolicLink() || !found.isDirectory() || found.dev === 0n || found.ino === 0n) throw invalid('root identity');
  return Object.freeze({
    schema: 'ROOT_IDENTITY_V1',
    platform,
    canonicalPathSha256: sha256(Buffer.from(canonical, 'utf8')),
    deviceIdDecimal: found.dev.toString(10),
    inodeDecimal: found.ino.toString(10),
  });
}

function expectedIdentity(encoded: string): unknown {
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.length > 4096 || bytes.toString('base64url') !== encoded) throw invalid('root identity encoding');
  return parseCanonicalJsonScj1(bytes.toString('utf8'), invalid, { maximumBytes: 4096 });
}

function hashRegularFile(path: string, maximumBytes = 512 * 1024 ** 2): { readonly bytes: number; readonly sha256: string; readonly mode: number } {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maximumBytes)) throw invalid('regular file identity');
  const hash = createHash('sha256');
  const fd = openCandidateBootstrapRegularFile(path);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeNs !== before.mtimeNs)
      throw invalid('regular file drift');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (let position = 0; position < Number(before.size); ) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, Number(before.size) - position), position);
      if (count <= 0) throw invalid('regular file read');
      hash.update(chunk.subarray(0, count));
      position += count;
    }
  } catch (error) {
    return productionResourceCleanupPolicy.rethrow(error, 'candidate file hash failed and its handle could not be closed', [() => closeSync(fd)]);
  }
  closeSync(fd);
  const after = lstatSync(path, { bigint: true });
  if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs)
    throw invalid('regular file changed');
  return Object.freeze({ bytes: Number(before.size), sha256: hash.digest('hex'), mode: Number(before.mode & 0o777n) });
}

function readRegularFileExact(path: string, maximumBytes: number): Buffer {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maximumBytes)) {
    throw invalid('bounded regular file identity');
  }
  const fd = openCandidateBootstrapRegularFile(path);
  let bytes: Buffer;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeNs !== before.mtimeNs) {
      throw invalid('bounded regular file drift');
    }
    bytes = Buffer.alloc(Number(before.size));
    for (let position = 0; position < bytes.length; ) {
      const count = readSync(fd, bytes, position, bytes.length - position, position);
      if (count <= 0) throw invalid('bounded regular file read');
      position += count;
    }
    const after = lstatSync(path, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs) {
      throw invalid('bounded regular file changed');
    }
  } catch (error) {
    return productionResourceCleanupPolicy.rethrow(error, 'candidate file read failed and its handle could not be closed', [() => closeSync(fd)]);
  }
  closeSync(fd);
  return bytes;
}

function attestUiBootstrap(root: string, relative: string, expectedDigest: string): void {
  const parsed = artifactPath(`${relative}/index.html`);
  const path = join(root, ...parsed.components);
  const identity = hashRegularFile(path, 2 * 1024 * 1024);
  if (identity.sha256 !== expectedDigest || identity.bytes < 16) throw invalid('UI bootstrap identity');
  const bytes = readRegularFileExact(path, 2 * 1024 * 1024);
  if (sha256(bytes) !== expectedDigest) throw invalid('UI bootstrap changed after inventory attestation');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes) || !/<(?:html|body|main|div)\b/iu.test(text) || !/<\/(?:html|body|main|div)>/iu.test(text))
    throw invalid('UI bootstrap content');
}

function executableInventory(
  root: string,
  input: Readonly<Record<ArgumentName, string>>,
): {
  readonly digest: string;
  readonly entrypointDigest: string;
  readonly candidateDigest: string;
  readonly uiIndexDigest: string;
} {
  const nativeExecutables = nativeExecutableArtifactPaths(process.platform);
  const entrypoint = artifactPath(input['entrypoint-relative']);
  const candidate = artifactPath(input['candidate-attestation-entrypoint-relative']);
  const uiRoot = artifactPath(input['ui-root-relative']);
  const pending: Array<{ absolute: string; components: string[] }> = [{ absolute: root, components: [] }];
  const files: Array<{ path: string; bytes: number; sha256: string; modeClass: 'REGULAR_0644' | 'EXECUTABLE_0755' }> = [];
  let total = 0;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const name of readdirSync(directory.absolute).sort().reverse()) {
      const components = [...directory.components, name];
      const parsed = artifactPath(components.join('/'));
      const absolute = join(directory.absolute, name);
      const metadata = lstatSync(absolute, { bigint: true });
      if (metadata.isSymbolicLink()) throw invalid('inventory link');
      if (metadata.isDirectory()) {
        pending.push({ absolute, components });
        continue;
      }
      const file = hashRegularFile(absolute);
      total += file.bytes;
      if (files.length >= 10_000 || total > 4 * 1024 ** 3) throw invalid('inventory bound');
      const executable = parsed.key === entrypoint.key || parsed.key === candidate.key || nativeExecutables.has(parsed.path);
      if (process.platform !== 'win32' && file.mode !== (executable ? 0o700 : 0o600)) throw invalid('inventory mode');
      files.push({
        path: parsed.path,
        bytes: file.bytes,
        sha256: file.sha256,
        modeClass: executable ? 'EXECUTABLE_0755' : 'REGULAR_0644',
      });
    }
  }
  files.sort((left, right) => {
    const leftKey = artifactPath(left.path).key;
    const rightKey = artifactPath(right.path).key;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  for (let index = 1; index < files.length; index += 1) {
    const previous = artifactPath(files[index - 1]!.path).key;
    const current = artifactPath(files[index]!.path).key;
    if (current === previous || current.startsWith(`${previous}/`)) throw invalid('inventory collision');
  }
  const inventory = {
    schema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
    buildIdentity: input['build-identity'],
    platform: input.platform,
    arch: input.arch,
    entrypointRelative: entrypoint.path,
    uiRootRelative: uiRoot.path,
    files,
  };
  const byPath = new Map(files.map((file) => [artifactPath(file.path).key, file]));
  const uiIndex = byPath.get(`${uiRoot.key}/index.html`);
  return Object.freeze({
    digest: sha256(Buffer.from(canonicalJsonScj1(inventory, invalid), 'utf8')),
    entrypointDigest: byPath.get(entrypoint.key)?.sha256 ?? '',
    candidateDigest: byPath.get(candidate.key)?.sha256 ?? '',
    uiIndexDigest: uiIndex?.modeClass === 'REGULAR_0644' ? uiIndex.sha256 : '',
  });
}

function databaseMetadata(database: DatabaseSync): { readonly schema_family: string; readonly schema_version: number; readonly restore_epoch: number } {
  const rows = database.prepare('SELECT schema_family, schema_version, restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1').all();
  if (rows.length !== 1) throw invalid('database metadata');
  const row = rows[0] as Record<string, unknown>;
  if (
    typeof row['schema_family'] !== 'string' ||
    !Number.isSafeInteger(row['schema_version']) ||
    !Number.isSafeInteger(row['restore_epoch']) ||
    (row['restore_epoch'] as number) < 0
  )
    throw invalid('database metadata fields');
  return {
    schema_family: row['schema_family'],
    schema_version: row['schema_version'] as number,
    restore_epoch: row['restore_epoch'] as number,
  };
}

function assertDatabase(database: DatabaseSync, family: string, version: number, restoreEpoch: number): ReturnType<typeof databaseMetadata> {
  const metadata = databaseMetadata(database);
  if (metadata.schema_family !== family || metadata.schema_version !== version || metadata.restore_epoch !== restoreEpoch) {
    throw invalid('database schema identity');
  }
  const quick = database.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
  if (quick.length !== 1 || quick[0]?.['quick_check'] !== 'ok') throw invalid('database quick check');
  if (database.prepare('PRAGMA foreign_key_check').all().length !== 0) throw invalid('database foreign keys');
  return metadata;
}

function bindCandidateData(database: DatabaseSync, dataGenerationId: string, activePairBindingId: string): void {
  const rows = database.prepare('SELECT installation_id, data_generation_id, active_pair_binding_id FROM app_installations').all();
  if (rows.length !== 1) throw invalid('installation binding denominator');
  const row = rows[0] as Record<string, unknown>;
  if (typeof row['installation_id'] !== 'string' || typeof row['data_generation_id'] !== 'string' || typeof row['active_pair_binding_id'] !== 'string')
    throw invalid('installation binding fields');
  const result = database
    .prepare(`UPDATE app_installations
    SET data_generation_id = ?, active_pair_binding_id = ?
    WHERE installation_id = ? AND data_generation_id = ? AND active_pair_binding_id = ?`)
    .run(dataGenerationId, activePairBindingId, row['installation_id'], row['data_generation_id'], row['active_pair_binding_id']);
  if (result.changes !== 1) throw invalid('installation binding CAS');
}

function assertCandidateDataBinding(database: DatabaseSync, dataGenerationId: string, activePairBindingId: string): void {
  const rows = database
    .prepare(`SELECT 1 AS present FROM app_installations
    WHERE data_generation_id = ? AND active_pair_binding_id = ?`)
    .all(dataGenerationId, activePairBindingId);
  if (rows.length !== 1) throw invalid('candidate data binding');
}

function noJournal(dataRoot: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      lstatSync(join(dataRoot, `sapilume.db${suffix}`));
      throw invalid('database sidecar remains');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function run(): void {
  const input = argumentsExact(process.argv.slice(2));
  if (
    (input.phase !== 'MIGRATE' && input.phase !== 'ATTEST') ||
    (input.platform !== 'darwin' && input.platform !== 'win32') ||
    (input.arch !== 'x64' && input.arch !== 'arm64') ||
    input.platform !== process.platform ||
    input.arch !== process.arch ||
    !UUID.test(input['operation-id']) ||
    !UUID.test(input['pair-id']) ||
    !UUID.test(input['executable-generation-id']) ||
    !UUID.test(input['data-generation-id']) ||
    !SHA256.test(input['package-digest']) ||
    !SHA256.test(input['migration-plan-digest']) ||
    !SHA256.test(input['entrypoint-digest']) ||
    !SHA256.test(input['candidate-attestation-entrypoint-digest']) ||
    !SHA256.test(input['executable-inventory-digest']) ||
    !/^[A-Za-z0-9_-]{43}$/u.test(input.challenge) ||
    integer(input['stable-launcher-contract-version'], 'launcher contract') !== 1
  )
    throw invalid('request contract');
  const schemaVersion = integer(input['schema-version'], 'schema version');
  const restoreEpoch = integer(input['restore-epoch'], 'restore epoch');
  const executableRoot = realpathSync.native(process.cwd());
  const dataRoot = realpathSync.native(input['candidate-data-root']);
  const executableRootIdentity = rootIdentity(executableRoot, input.platform);
  const dataDirIdentity = rootIdentity(dataRoot, input.platform);
  if (
    canonicalJsonScj1(executableRootIdentity) !== canonicalJsonScj1(expectedIdentity(input['executable-root-identity'])) ||
    canonicalJsonScj1(dataDirIdentity) !== canonicalJsonScj1(expectedIdentity(input['data-dir-identity']))
  )
    throw invalid('root identity mismatch');
  const inventory = executableInventory(executableRoot, input);
  if (inventory.digest !== input['executable-inventory-digest']) throw invalid('executable inventory digest mismatch');
  if (inventory.entrypointDigest !== input['entrypoint-digest']) throw invalid('Core entrypoint digest mismatch');
  if (inventory.candidateDigest !== input['candidate-attestation-entrypoint-digest']) throw invalid('candidate entrypoint digest mismatch');
  if (inventory.uiIndexDigest.length === 0) throw invalid('UI index absent');
  const planPath = join(executableRoot, 'candidate', 'migration-plan.scj1');
  const planFile = readRegularFileExact(planPath, 1024 * 1024);
  const planBytes = planFile.toString('utf8');
  if (!Buffer.from(planBytes, 'utf8').equals(planFile)) throw invalid('migration plan UTF-8');
  const plan = parseCanonicalJsonScj1(planBytes, invalid, { maximumBytes: 1024 * 1024 }) as Record<string, unknown>;
  if (
    sha256(planFile) !== input['migration-plan-digest'] ||
    plan['schema'] !== 'SAPKG_MIGRATION_PLAN_V1' ||
    plan['family'] !== input['schema-family'] ||
    plan['output'] !== schemaVersion ||
    typeof plan['inputMin'] !== 'number' ||
    typeof plan['inputMax'] !== 'number' ||
    !Array.isArray(plan['steps'])
  )
    throw invalid('migration plan');
  const migrationsDir = join(executableRoot, 'db', 'global-migrations');
  const available = previewRuntimeMigrations(migrationsDir, plan['inputMin']);
  if (available.schemaFamily !== plan['family'] || available.targetVersion !== schemaVersion || available.steps.length !== plan['steps'].length)
    throw invalid('migration plan differs from the runtime ledger');
  for (const [index, runtime] of available.steps.entries()) {
    const step = plan['steps'][index] as Record<string, unknown>;
    const scriptRelative = `db/global-migrations/${runtime.name}`;
    if (step['fromSchema'] !== runtime.fromVersion || step['toSchema'] !== runtime.toVersion || step['scriptRelative'] !== scriptRelative)
      throw invalid('migration step differs from the runtime ledger');
    const script = readRegularFileExact(join(migrationsDir, runtime.name), 16 * 1024 * 1024);
    if (sha256(script) !== step['scriptSha256']) throw invalid('migration script digest');
  }
  const databasePath = join(dataRoot, 'sapilume.db');
  let migration: null | { fromSchema: number; toSchema: number; appliedMigrationDigest: string } = null;
  let uiSmoke: null | { indexSha256: string; health: 'PASSED'; ui: 'PASSED' } = null;
  let observedRestoreEpoch!: number;
  if (input.phase === 'MIGRATE') {
    noJournal(dataRoot);
    const database = new DatabaseSync(databasePath, { timeout: 5_000 });
    try {
      const metadata = databaseMetadata(database);
      if (metadata.schema_family !== input['schema-family'] || metadata.restore_epoch !== restoreEpoch) throw invalid('database schema identity');
      const fromSchema = metadata.schema_version;
      if (fromSchema < plan['inputMin'] || fromSchema > plan['inputMax']) throw invalid('database version is outside the signed input range');
      const applied = runMigrations(migrationDatabase(database), migrationsDir);
      if (applied.length !== schemaVersion - fromSchema) throw invalid('runtime ledger did not apply the signed migration range');
      bindCandidateData(database, input['data-generation-id'], input['active-pair-binding-id']);
      observedRestoreEpoch = assertDatabase(database, input['schema-family'], schemaVersion, restoreEpoch).restore_epoch;
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      migration = { fromSchema, toSchema: schemaVersion, appliedMigrationDigest: input['migration-plan-digest'] };
    } catch (error) {
      productionResourceCleanupPolicy.rethrow(error, 'candidate migration failed and its database could not be closed', [() => database.close()]);
    }
    database.close();
    noJournal(dataRoot);
  } else {
    noJournal(dataRoot);
    const immutableDatabaseUrl = pathToFileURL(databasePath);
    immutableDatabaseUrl.searchParams.set('immutable', '1');
    const database = new DatabaseSync(immutableDatabaseUrl, { readOnly: true, timeout: 5_000 });
    try {
      database.exec('PRAGMA query_only=ON');
      observedRestoreEpoch = assertDatabase(database, input['schema-family'], schemaVersion, restoreEpoch).restore_epoch;
      if (validatedRuntimeSchemaVersion(migrationDatabase(database), migrationsDir) !== schemaVersion) throw invalid('candidate ledger version differs');
      assertCandidateDataBinding(database, input['data-generation-id'], input['active-pair-binding-id']);
    } catch (error) {
      productionResourceCleanupPolicy.rethrow(error, 'candidate attestation failed and its database could not be closed', [() => database.close()]);
    }
    database.close();
    noJournal(dataRoot);
    attestUiBootstrap(executableRoot, input['ui-root-relative'], inventory.uiIndexDigest);
    uiSmoke = { indexSha256: inventory.uiIndexDigest, health: 'PASSED', ui: 'PASSED' };
  }
  const receipt = {
    schema: 'CANDIDATE_ATTESTATION_V1',
    challenge: input.challenge,
    phase: input.phase,
    operationId: input['operation-id'],
    pairId: input['pair-id'],
    executableGenerationId: input['executable-generation-id'],
    dataGenerationId: input['data-generation-id'],
    activePairBindingId: input['active-pair-binding-id'],
    executableRootIdentity,
    dataDirIdentity,
    packageDigest: input['package-digest'],
    buildIdentity: input['build-identity'],
    migrationPlanDigest: input['migration-plan-digest'],
    platform: input.platform,
    arch: input.arch,
    entrypointRelative: input['entrypoint-relative'],
    entrypointDigest: input['entrypoint-digest'],
    candidateAttestationEntrypointRelative: input['candidate-attestation-entrypoint-relative'],
    candidateAttestationEntrypointDigest: input['candidate-attestation-entrypoint-digest'],
    uiRootRelative: input['ui-root-relative'],
    executableInventoryDigest: input['executable-inventory-digest'],
    stableLauncherContractVersion: 1,
    schemaFamily: input['schema-family'],
    schemaVersion,
    restoreEpoch: observedRestoreEpoch,
    migration,
    uiSmoke,
  };
  const bytes = Buffer.from(canonicalJsonScj1(receipt, invalid), 'utf8');
  if (bytes.length > 24 * 1024) throw invalid('receipt size');
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(bytes.length);
  process.stdout.write(Buffer.concat([length, bytes]));
}

try {
  run();
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  const detail = message.startsWith('CANDIDATE_ATTESTATION_INVALID: ')
    ? message
        .slice('CANDIDATE_ATTESTATION_INVALID: '.length)
        .toUpperCase()
        .replace(/[^A-Z0-9]+/gu, '_')
        .replace(/^_+|_+$/gu, '')
    : 'RUNTIME_FAILED';
  process.stderr.write(`CANDIDATE_ATTESTATION_${detail || 'FAILED'}\n`);
  process.exitCode = 1;
}
