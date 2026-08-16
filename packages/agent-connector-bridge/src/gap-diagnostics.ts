import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  lstatSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AgentConnectorGapMarkerSchema,
  type AgentConnectorGapMarker,
} from '@sapilume/contracts/agent-connector-contract';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import {
  appendUtf8RegularFileNoFollow,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
} from './safe-files.js';

const MAX_DIAGNOSTICS_BYTES = 256 * 1024;
const RETAINED_BYTES = 128 * 1024;
const LOCK_STALE_MS = 30_000;
const LOCK_ATTEMPTS = 20;
const LOCK_RETRY_MS = 5;
const MAX_PENDING_MARKERS = 64;

function acquireDiagnosticsLock(file: string): (() => void) | null {
  const lock = `${file}.lock`;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      mkdirSync(lock);
      return () => rmdirSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const metadata = lstatSync(lock);
        if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
          throw new Error('diagnostics lock path must be a non-symbolic-link directory');
        }
        if (Date.now() - metadata.mtimeMs > LOCK_STALE_MS) {
          rmdirSync(lock);
          continue;
        }
      } catch (lockError) {
        if ((lockError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw lockError;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    }
  }
  return null;
}

function spillGapMarker(file: string, line: string): boolean {
  const start = Number.parseInt(randomUUID().slice(0, 8), 16) % MAX_PENDING_MARKERS;
  for (let offset = 0; offset < MAX_PENDING_MARKERS; offset += 1) {
    const slot = (start + offset) % MAX_PENDING_MARKERS;
    try {
      writeFileSync(`${file}.pending-${slot.toString().padStart(2, '0')}`, `${line}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return false;
}

function rotateIfNeeded(file: string): void {
  const stat = lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('diagnostics path must be a non-symbolic-link regular file');
  }
  if (stat.size <= MAX_DIAGNOSTICS_BYTES) return;
  const temporary = `${file}.tmp-${randomUUID()}`;
  try {
    const content = readUtf8RegularFileNoFollow(file, MAX_DIAGNOSTICS_BYTES * 2).content;
    const retained = content.slice(content.length - RETAINED_BYTES);
    const firstNewline = retained.indexOf('\n');
    const trimmed = firstNewline >= 0 ? retained.slice(firstNewline + 1) : retained;
    writeFileSync(temporary, trimmed, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'diagnostics rotation failed and its temporary file remained',
      );
    }
    throw error;
  }
}

/**
 * Persist a generic connector gap without retaining content or native IDs.
 * Every concrete bridge shares this bounded writer so a future adapter does
 * not invent a second diagnostics file or gap protocol.
 */
export function appendAgentConnectorGapMarker(
  dataDir: string,
  marker: Omit<AgentConnectorGapMarker, 'markerId' | 'atMs' | 'contractVersion'>,
): boolean {
  const record = AgentConnectorGapMarkerSchema.parse({
    ...marker,
    markerId: randomUUID(),
    atMs: Date.now(),
    contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
  });
  const file = join(dataDir, PLATFORM_DIAGNOSTICS_FILENAME);
  const line = JSON.stringify(record);
  try {
    ensureNonSymlinkDirectory(dataDir);
    const release = acquireDiagnosticsLock(file);
    if (release === null) return spillGapMarker(file, line);
    try {
      appendUtf8RegularFileNoFollow(file, `${line}\n`);
      rotateIfNeeded(file);
    } finally {
      release();
    }
    return true;
  } catch {
    return false;
  }
}
