import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const coreRoot = resolve(import.meta.dirname, '..', 'apps', 'core');
const outputRoot = join(coreRoot, 'dist', 'adapters', 'sqlite');

if (process.platform === 'darwin') {
  if (!['arm64', 'x64'].includes(process.arch)) throw new Error('SQLITE_CHECKPOINT_BUILD_ARCH_UNSUPPORTED');
  const require = createRequire(join(coreRoot, 'package.json'));
  const sqliteRoot = dirname(require.resolve('better-sqlite3/package.json'));
  // The pinned dependency's mandatory install script owns this exact archive.
  // Never compile another amalgamation or silently select system SQLite.
  const archive = join(sqliteRoot, 'build', 'Release', 'sqlite3.a');
  const headerRoot = join(sqliteRoot, 'build', 'Release', 'obj', 'gen', 'sqlite3');
  for (const path of [archive, join(headerRoot, 'sqlite3.h')]) {
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('SQLITE_CHECKPOINT_BUILD_INPUT_INVALID');
  }
  const output = join(outputRoot, 'database-checkpoint');
  const compiled = spawnSync(
    'clang',
    [
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-pthread',
      '-Wl,-reproducible',
      '-arch',
      process.arch === 'arm64' ? 'arm64' : 'x86_64',
      '-I',
      headerRoot,
      join(coreRoot, 'src', 'adapters', 'sqlite', 'native', 'checkpoint.c'),
      archive,
      '-o',
      output,
    ],
    { stdio: 'inherit', timeout: 120_000 },
  );
  if (compiled.error !== undefined) throw compiled.error;
  if (compiled.status !== 0) throw new Error(`SQLITE_CHECKPOINT_BUILD_FAILED: ${compiled.status}, ${compiled.signal}`);
  chmodSync(output, 0o700);
  const identity = spawnSync(output, ['--build-identity'], { encoding: 'utf8', timeout: 5_000, maxBuffer: 64 * 1024 });
  if (identity.error !== undefined) throw identity.error;
  if (identity.status !== 0 || identity.stderr !== '') throw new Error('SQLITE_CHECKPOINT_BUILD_IDENTITY_FAILED');
  const [sourceId, ...options] = identity.stdout.trimEnd().split('\n');
  const database = new (require('better-sqlite3'))(':memory:');
  try {
    const expectedSource = database.prepare('SELECT sqlite_source_id() AS id').get().id;
    const expectedOptions = database
      .pragma('compile_options')
      .map((row) => row.compile_options)
      .sort();
    if (sourceId !== expectedSource || JSON.stringify(options.sort()) !== JSON.stringify(expectedOptions)) {
      throw new Error('SQLITE_CHECKPOINT_BUILD_IDENTITY_MISMATCH');
    }
    if (database.prepare("SELECT sqlite_compileoption_used('DIRECT_OVERFLOW_READ') AS enabled").get().enabled !== 0) {
      throw new Error('SQLITE_CHECKPOINT_BUILD_OPTIONS_MISMATCH');
    }
  } finally {
    database.close();
  }
  // The Windows entry remains source-owned but has no macOS runtime consumer.
  for (const extension of ['.js', '.js.map', '.d.ts']) rmSync(join(outputRoot, `database-checkpoint-entry${extension}`));
}
