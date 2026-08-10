import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/connector-contract';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';

/**
 * PlatformDiagnostics GapMarker (plan §4.2): a bounded, content-free marker
 * the stateless bridge writes when core cannot accept or evaluate an event.
 * It records time, event kind, error type and contract version only — never
 * prompts, native identities, digests or reversible summaries. Core
 * materializes these in Needs Attention when it recovers (F0-09).
 */
export interface GapMarker {
  readonly atMs: number;
  readonly markerId: string;
  readonly source: 'codex-hook-bridge';
  readonly eventKind: string;
  readonly errorCode: string;
  readonly contractVersion: number;
}

const DIAGNOSTICS_FILE = PLATFORM_DIAGNOSTICS_FILENAME;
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
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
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
        if ((lockError as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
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
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
    }
  }
  return false;
}

export function appendGapMarker(
  dataDir: string,
  marker: Omit<GapMarker, 'markerId' | 'atMs' | 'source' | 'contractVersion'>,
): boolean {
  const file = join(dataDir, DIAGNOSTICS_FILE);
  const line = JSON.stringify({
    atMs: Date.now(),
    markerId: randomUUID(),
    source: 'codex-hook-bridge',
    eventKind: marker.eventKind,
    errorCode: marker.errorCode,
    contractVersion: CONNECTOR_CONTRACT_VERSION,
  });
  try {
    mkdirSync(dataDir, { recursive: true });
    const release = acquireDiagnosticsLock(file);
    if (release === null) {
      // Fixed exclusive slots make contention spill strictly bounded. Full
      // slots return false so the bridge never reports a marker it lost.
      return spillGapMarker(file, line);
    }
    try {
      writeFileSync(file, `${line}\n`, { encoding: 'utf8', flag: 'a', mode: 0o600 });
      rotateIfNeeded(file);
    } finally {
      release();
    }
    return true;
  } catch {
    return false;
  }
}

function rotateIfNeeded(file: string): void {
  if (lstatSync(file).size <= MAX_DIAGNOSTICS_BYTES) {
    return;
  }
  const temporary = `${file}.tmp-${randomUUID()}`;
  try {
    const content = readFileSync(file, 'utf8');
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
