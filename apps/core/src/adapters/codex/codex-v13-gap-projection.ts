import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import type { SqliteDatabase } from '../sqlite/database.js';
import type { ActivityLog } from '../../support/activity-log.js';
import type { NeedsAttention } from '../../support/needs-attention.js';
import { CODEX_GAP_MARKER_OBJECT_KEY } from './codex-support-identity.js';

interface GapMarkerLike {
  markerId?: string;
  atMs?: number;
  eventKind?: string;
  errorCode?: string;
}

interface ProjectableMarker {
  readonly markerId: string;
  readonly errorCode: string;
}

const LOCK_STALE_MS = 30_000;
const LOCK_ATTEMPTS = 20;
const LOCK_RETRY_MS = 5;

function acquireDiagnosticsLock(file: string): (() => void) | null {
  const lock = `${file}.lock`;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      mkdirSync(lock);
      return () => rmdirSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return null;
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
        return null;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    }
  }
  return null;
}

function reconcileProjectionReceipts(
  db: SqliteDatabase,
  retainedMarkerIds: ReadonlySet<string>,
): void {
  db.transaction(() => {
    for (const row of db.all<{ marker_id: string }>(
      'SELECT marker_id FROM app_gap_marker_projection_receipts',
    )) {
      if (!retainedMarkerIds.has(row.marker_id)) {
        db.run(
          'DELETE FROM app_gap_marker_projection_receipts WHERE marker_id = ?',
          row.marker_id,
        );
      }
    }
  });
}

function claimCurrentFile(file: string): string | null {
  const release = acquireDiagnosticsLock(file);
  if (release === null) {
    return null;
  }
  try {
    if (!existsSync(file)) {
      return null;
    }
    const claimed = `${file}.projecting-${randomUUID()}`;
    renameSync(file, claimed);
    return claimed;
  } catch {
    return null;
  } finally {
    release();
  }
}

function corruptMarker(rawLine: string): ProjectableMarker {
  return {
    markerId: `corrupt-sha256:${createHash('sha256').update(rawLine, 'utf8').digest('hex')}`,
    errorCode: 'GAP_MARKER_CORRUPT',
  };
}

function projectionFailureMarkerId(path: string): string {
  return `projection-error-sha256:${createHash('sha256').update(path, 'utf8').digest('hex')}`;
}

function readProjectableMarkers(path: string): ProjectableMarker[] | null {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .flatMap((line) => {
        try {
          const marker = JSON.parse(line) as GapMarkerLike;
          if (
            typeof marker.markerId !== 'string' ||
            marker.markerId.length === 0 ||
            typeof marker.errorCode !== 'string' ||
            marker.errorCode.length === 0
          ) {
            return [corruptMarker(line)];
          }
          return [
            {
              markerId: marker.markerId,
              errorCode: marker.errorCode,
            },
          ];
        } catch {
          // The content-free fields are unrecoverable, but silently deleting
          // a corrupt line would erase the fact that an event gap occurred.
          return [corruptMarker(line)];
        }
      });
  } catch {
    return null;
  }
}

function existingClaims(dataDir: string, fileName: string): string[] {
  try {
    return readdirSync(dataDir)
      .filter(
        (name) =>
          name === `${fileName}.projecting` ||
          name === `${fileName}.tmp` ||
          name.startsWith(`${fileName}.projecting-`) ||
          name.startsWith(`${fileName}.pending-`) ||
          name.startsWith(`${fileName}.tmp-`),
      )
      .map((name) => join(dataDir, name));
  } catch {
    return [];
  }
}

/**
 * Claims every bridge diagnostics file, materializes each marker exactly once,
 * and removes claims only after the database transaction commits. New bridge
 * appends use a fresh base file; a crash at any point is replay-safe.
 */
export function materializeGapMarkers(
  dataDir: string,
  db: SqliteDatabase,
  needsAttention: NeedsAttention,
  activityLog: ActivityLog,
): number {
  const file = join(dataDir, PLATFORM_DIAGNOSTICS_FILENAME);
  const claims = existingClaims(dataDir, basename(file));
  const baseWasPresent = existsSync(file);
  const current = claimCurrentFile(file);
  if (current !== null) {
    claims.push(current);
  }
  const inspected = claims.map((path) => ({ path, markers: readProjectableMarkers(path) }));
  const readable = inspected
    .filter(
      (claim): claim is { path: string; markers: ProjectableMarker[] } =>
        claim.markers !== null,
    );
  const projectionFailureClaims: Array<{ path: string; marker: ProjectableMarker }> = inspected
    .filter((claim) => claim.markers === null)
    .map((claim) => ({
      path: claim.path,
      marker: {
        markerId: projectionFailureMarkerId(claim.path),
        errorCode: 'GAP_MARKER_UNREADABLE',
      },
    }));
  // The base file existed but could not be claimed (lock/filesystem failure).
  // Keep it in place for retry and project a content-free failure fact now.
  if (baseWasPresent && current === null && existsSync(file)) {
    projectionFailureClaims.push({
      path: file,
      marker: {
        markerId: projectionFailureMarkerId(file),
        errorCode: 'GAP_MARKER_UNREADABLE',
      },
    });
  }
  if (readable.length === 0 && projectionFailureClaims.length === 0) {
    reconcileProjectionReceipts(db, new Set());
    return 0;
  }

  const projected = db.transaction(() => {
    const unseen: ProjectableMarker[] = [];
    for (const marker of [
      ...readable.flatMap((claim) => claim.markers),
      ...projectionFailureClaims.map((claim) => claim.marker),
    ]) {
      const inserted = db.run(
        `INSERT OR IGNORE INTO app_gap_marker_projection_receipts
           (marker_id, projected_at_ms) VALUES (?, ?)`,
        marker.markerId,
        Date.now(),
      );
      if (inserted.changes === 1) {
        unseen.push(marker);
      }
    }
    if (unseen.length > 0) {
      const byError = new Map<string, number>();
      for (const marker of unseen) {
        byError.set(marker.errorCode, (byError.get(marker.errorCode) ?? 0) + 1);
      }
      const detail = [...byError.entries()]
        .map(([code, count]) => `${code} ×${count}`)
        .join(', ');
      needsAttention.open('CONNECTOR_GAP', CODEX_GAP_MARKER_OBJECT_KEY, detail);
      activityLog.record('GAP_MARKERS_PROJECTED', 'connector', 'codex', detail);
    }
    return unseen.length;
  });

  const retainedMarkerIds = new Set<string>();
  for (const claim of readable) {
    try {
      rmSync(claim.path, { force: true });
    } catch {
      // The receipt makes a retained claim replay-safe on the next startup.
      claim.markers.forEach((marker) => retainedMarkerIds.add(marker.markerId));
    }
  }
  for (const failure of projectionFailureClaims) {
    if (existsSync(failure.path)) {
      retainedMarkerIds.add(failure.marker.markerId);
    }
  }
  reconcileProjectionReceipts(db, retainedMarkerIds);
  return projected;
}
