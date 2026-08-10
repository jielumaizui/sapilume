import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';

export class ResetTestDataRefused extends Error {
  constructor(
    readonly code: 'RESET_TARGET_REFUSED' | 'RESET_PLAN_STALE' | 'RESET_EXECUTION_FAILED',
    detail: string,
  ) {
    super(`test-data reset refused: ${detail}`);
    this.name = 'ResetTestDataRefused';
  }
}

export interface ResetInventoryEntry {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface TestDataResetPlan {
  dataDir: string;
  filesystemIdentity: { dev: string; ino: string };
  family: 'retired-schema-test';
  installationId: string | null;
  inventory: readonly ResetInventoryEntry[];
  totalBytes: number;
  moveToSiblingRecoveryDirectory: true;
  createSchemaFamily: 'sapilume-global-v1';
  planDigest: string;
}

function hashFile(path: string): string {
  const digest = createHash('sha256');
  const fd = openSync(path, 'r');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      digest.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return digest.digest('hex');
}

function inventoryOf(root: string): ResetInventoryEntry[] {
  const entries: ResetInventoryEntry[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.sapilume-core.lock') continue;
      const path = join(directory, entry.name);
      const metadata = lstatSync(path);
      if (metadata.isSymbolicLink()) {
        throw new ResetTestDataRefused('RESET_TARGET_REFUSED', `symlink entry is not allowed: ${path}`);
      }
      if (metadata.isDirectory()) {
        visit(path);
        continue;
      }
      if (!metadata.isFile()) {
        throw new ResetTestDataRefused('RESET_TARGET_REFUSED', `non-regular entry is not allowed: ${path}`);
      }
      entries.push({
        relativePath: relative(root, path).split(sep).join('/'),
        sizeBytes: metadata.size,
        sha256: hashFile(path),
      });
    }
  };
  visit(root);
  return entries;
}

function digestPlan(plan: Omit<TestDataResetPlan, 'planDigest'>): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

function canonicalTarget(dataDir: string, defaultProductionDataDir: string): string {
  if (!isAbsolute(dataDir) || !existsSync(dataDir)) {
    throw new ResetTestDataRefused('RESET_TARGET_REFUSED', 'target must be an existing absolute directory');
  }
  const metadata = lstatSync(dataDir);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new ResetTestDataRefused('RESET_TARGET_REFUSED', 'target must be a non-symlink directory');
  }
  const target = realpathSync.native(dataDir);
  const home = realpathSync.native(homedir());
  const production = existsSync(defaultProductionDataDir)
    ? realpathSync.native(defaultProductionDataDir)
    : resolve(defaultProductionDataDir);
  if (target === '/' || target === home || target === production || basename(target).length === 0) {
    throw new ResetTestDataRefused('RESET_TARGET_REFUSED', 'root, home, and the default production data directory are forbidden');
  }
  if (target.startsWith(home + sep) && !basename(target).toLowerCase().includes('test')) {
    throw new ResetTestDataRefused('RESET_TARGET_REFUSED', 'a home descendant must be explicitly named as test data');
  }
  return target;
}

function retiredSchemaIdentity(dataDir: string): { family: 'retired-schema-test'; installationId: string | null } {
  const dbPath = join(dataDir, 'sapilume.db');
  if (!existsSync(dbPath) || !lstatSync(dbPath).isFile()) {
    throw new ResetTestDataRefused('RESET_TARGET_REFUSED', 'target has no regular sapilume.db');
  }
  const db = openDatabase(dbPath, 1_000);
  try {
    const global = db.get<{ count: number }>(
      `SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name='sl_schema_metadata'`,
    )?.count ?? 0;
    const retiredScopeTable = db.get<{ count: number }>(
      `SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name='uc_projects'`,
    )?.count ?? 0;
    if (global !== 0 || retiredScopeTable !== 1) {
      throw new ResetTestDataRefused('RESET_TARGET_REFUSED', 'only an explicit retired-schema test family can be reset');
    }
    const installation = db.get<{ installation_id: string }>(
      `SELECT installation_id FROM app_installations LIMIT 1`,
    );
    return { family: 'retired-schema-test', installationId: installation?.installation_id ?? null };
  } finally {
    db.close();
  }
}

export function planTestDataReset(input: {
  dataDir: string;
  defaultProductionDataDir: string;
}): TestDataResetPlan {
  const dataDir = canonicalTarget(input.dataDir, input.defaultProductionDataDir);
  const identity = statSync(dataDir, { bigint: true });
  const retired = retiredSchemaIdentity(dataDir);
  const inventory = inventoryOf(dataDir);
  const planWithoutDigest = {
    dataDir,
    filesystemIdentity: { dev: identity.dev.toString(), ino: identity.ino.toString() },
    family: retired.family,
    installationId: retired.installationId,
    inventory,
    totalBytes: inventory.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    moveToSiblingRecoveryDirectory: true as const,
    createSchemaFamily: 'sapilume-global-v1' as const,
  };
  return { ...planWithoutDigest, planDigest: digestPlan(planWithoutDigest) };
}

function fsyncDirectory(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function executeTestDataReset(input: {
  dataDir: string;
  planDigest: string;
  defaultProductionDataDir: string;
  migrationsDir: string;
}): { recoveryDirectory: string; dataDir: string; schemaFamily: 'sapilume-global-v1' } {
  const planned = planTestDataReset(input);
  if (planned.planDigest !== input.planDigest) {
    throw new ResetTestDataRefused('RESET_PLAN_STALE', 'filesystem identity or inventory changed after plan');
  }
  const lock = acquireCoreInstanceLock(planned.dataDir);
  let recoveryDirectory: string | null = null;
  const stagingDirectory = join(
    dirname(planned.dataDir),
    `.${basename(planned.dataDir)}.global-staging-${randomUUID()}`,
  );
  let oldDirectoryMoved = false;
  let freshDirectoryPublished = false;
  try {
    const lockedPlan = planTestDataReset(input);
    if (lockedPlan.planDigest !== planned.planDigest) {
      throw new ResetTestDataRefused('RESET_PLAN_STALE', 'target changed while acquiring the exclusive lock');
    }
    mkdirSync(stagingDirectory, { mode: 0o700 });
    const fresh = openDatabase(join(stagingDirectory, 'sapilume.db'), 1_000);
    try {
      runMigrations(fresh, input.migrationsDir);
    } finally {
      fresh.close();
    }
    fsyncDirectory(stagingDirectory);

    recoveryDirectory = join(
      dirname(planned.dataDir),
      `${basename(planned.dataDir)}.pre-global-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`,
    );
    renameSync(planned.dataDir, recoveryDirectory);
    oldDirectoryMoved = true;
    renameSync(stagingDirectory, planned.dataDir);
    freshDirectoryPublished = true;
    fsyncDirectory(dirname(planned.dataDir));
    lock.release();
    rmSync(join(recoveryDirectory, '.sapilume-core.lock'), { recursive: true, force: true });
    fsyncDirectory(recoveryDirectory);
    return {
      recoveryDirectory,
      dataDir: planned.dataDir,
      schemaFamily: 'sapilume-global-v1',
    };
  } catch (error) {
    if (oldDirectoryMoved && !freshDirectoryPublished && recoveryDirectory !== null) {
      try {
        if (!existsSync(planned.dataDir)) {
          renameSync(recoveryDirectory, planned.dataDir);
          fsyncDirectory(dirname(planned.dataDir));
        } else {
          throw new Error(`another process created ${planned.dataDir}; original data remains at ${recoveryDirectory}`);
        }
      } catch (rollbackError) {
        throw new ResetTestDataRefused(
          'RESET_EXECUTION_FAILED',
          `reset failed and recovery rollback also failed: ${String(rollbackError)}`,
        );
      }
    }
    throw error;
  } finally {
    if (!freshDirectoryPublished) {
      rmSync(stagingDirectory, { recursive: true, force: true });
    }
    lock.release();
  }
}
