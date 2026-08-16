import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import {
  assertNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
} from '@sapilume/agent-connector-bridge/safe-files';
import { AgentConnectorGapMarkerSchema } from '@sapilume/contracts/agent-connector-contract';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import type { SqliteDatabase } from '../sqlite/database.js';
import type { ActivityLog } from '../../support/activity-log.js';
import type { NeedsAttention } from '../../support/needs-attention.js';

const GENERIC_GAP_MARKER_OBJECT_KEY = 'agent-connector';
const LOCK_STALE_MS = 30_000;
const LOCK_ATTEMPTS = 20;
const LOCK_RETRY_MS = 5;

interface ProjectableMarker {
  readonly markerId: string;
  readonly agentType: string;
  readonly errorCode: string;
}

function acquireDiagnosticsLock(file: string): (() => void) | null {
  const lock = `${file}.lock`;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      mkdirSync(lock);
      return () => rmdirSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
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
        return null;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    }
  }
  return null;
}

function reconcileProjectionReceipts(db: SqliteDatabase, retainedMarkerIds: ReadonlySet<string>): void {
  db.transaction(() => {
    for (const row of db.all<{ marker_id: string }>(
      'SELECT marker_id FROM app_gap_marker_projection_receipts',
    )) {
      if (!retainedMarkerIds.has(row.marker_id)) {
        db.run('DELETE FROM app_gap_marker_projection_receipts WHERE marker_id = ?', row.marker_id);
      }
    }
  });
}

function claimCurrentFile(file: string): string | null {
  const release = acquireDiagnosticsLock(file);
  if (release === null) return null;
  try {
    try {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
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
    agentType: GENERIC_GAP_MARKER_OBJECT_KEY,
    errorCode: 'GAP_MARKER_CORRUPT',
  };
}

function projectionFailureMarker(path: string): ProjectableMarker {
  return {
    markerId: `projection-error-sha256:${createHash('sha256').update(path, 'utf8').digest('hex')}`,
    agentType: GENERIC_GAP_MARKER_OBJECT_KEY,
    errorCode: 'GAP_MARKER_UNREADABLE',
  };
}

function readProjectableMarkers(path: string): ProjectableMarker[] | null {
  try {
    return readUtf8RegularFileNoFollow(path, 512 * 1024)
      .content
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        try {
          const parsed = AgentConnectorGapMarkerSchema.safeParse(JSON.parse(line));
          return parsed.success
            ? {
                markerId: parsed.data.markerId,
                agentType: parsed.data.agentType,
                errorCode: parsed.data.errorCode,
              }
            : corruptMarker(line);
        } catch {
          return corruptMarker(line);
        }
      });
  } catch {
    return null;
  }
}

function existingClaims(dataDir: string, fileName: string): string[] {
  try {
    assertNonSymlinkDirectory(dataDir);
    return readdirSync(dataDir)
      .filter((name) =>
        name === `${fileName}.projecting` ||
        name === `${fileName}.tmp` ||
        name.startsWith(`${fileName}.projecting-`) ||
        name.startsWith(`${fileName}.pending-`) ||
        name.startsWith(`${fileName}.tmp-`),
      )
      .map((name) => join(dataDir, name))
      .filter((path) => {
        try {
          const stat = lstatSync(path);
          // Symlinks are never claims. Other local entry types remain visible
          // as an explicit unreadable marker, without ever being opened.
          return !stat.isSymbolicLink();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

/**
 * Claims bridge diagnostics, materializes every generic gap exactly once,
 * and removes a claim only after the corresponding SQLite transaction commits.
 */
export function materializeAgentConnectorGapMarkers(
  dataDir: string,
  db: SqliteDatabase,
  needsAttention: NeedsAttention,
  activityLog: ActivityLog,
): number {
  try {
    assertNonSymlinkDirectory(dataDir);
  } catch {
    return 0;
  }
  const file = join(dataDir, PLATFORM_DIAGNOSTICS_FILENAME);
  const claims = existingClaims(dataDir, basename(file));
  const baseWasPresent = (() => {
    try {
      const stat = lstatSync(file);
      return stat.isFile() && !stat.isSymbolicLink();
    } catch {
      return false;
    }
  })();
  const current = claimCurrentFile(file);
  if (current !== null) claims.push(current);

  const inspected = claims.map((path) => ({ path, markers: readProjectableMarkers(path) }));
  const readable = inspected.filter(
    (claim): claim is { path: string; markers: ProjectableMarker[] } => claim.markers !== null,
  );
  const projectionFailureClaims = inspected
    .filter((claim) => claim.markers === null)
    .map((claim) => ({ path: claim.path, marker: projectionFailureMarker(claim.path) }));
  if (baseWasPresent && current === null) {
    projectionFailureClaims.push({ path: file, marker: projectionFailureMarker(file) });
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
      if (inserted.changes === 1) unseen.push(marker);
    }
    const byAgent = new Map<string, Map<string, number>>();
    for (const marker of unseen) {
      const byError = byAgent.get(marker.agentType) ?? new Map<string, number>();
      byError.set(marker.errorCode, (byError.get(marker.errorCode) ?? 0) + 1);
      byAgent.set(marker.agentType, byError);
    }
    for (const [agentType, byError] of byAgent) {
      const detail = [...byError.entries()].map(([code, count]) => `${code} ×${count}`).join(', ');
      needsAttention.open('CONNECTOR_GAP', agentType, detail);
      activityLog.record('GAP_MARKERS_PROJECTED', 'connector', agentType, detail);
    }
    return unseen.length;
  });

  const retainedMarkerIds = new Set<string>();
  for (const claim of readable) {
    try {
      rmSync(claim.path, { force: true });
    } catch {
      claim.markers.forEach((marker) => retainedMarkerIds.add(marker.markerId));
    }
  }
  for (const failure of projectionFailureClaims) {
    try {
      const stat = lstatSync(failure.path);
      if (stat.isFile() && !stat.isSymbolicLink()) retainedMarkerIds.add(failure.marker.markerId);
    } catch {
      // A vanished claim needs no retained receipt.
    }
  }
  reconcileProjectionReceipts(db, retainedMarkerIds);
  return projected;
}
