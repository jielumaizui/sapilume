import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import { AgentConnectorGapMarkerSchema } from '@sapilume/contracts/agent-connector-contract';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import type { SqliteDatabase } from '../sqlite/database.js';
import type { ActivityLog } from '../../support/activity-log.js';
import type { NeedsAttention } from '../../support/needs-attention.js';

const GENERIC_GAP_MARKER_OBJECT_KEY = 'agent-connector';
const MAX_PENDING_MARKERS = 64;

interface ProjectableMarker {
  readonly markerId: string;
  readonly agentType: string;
  readonly errorCode: string;
}

interface DiagnosticFile {
  readonly path: string;
  readonly removable: boolean;
}

type InspectedDiagnostic =
  | { readonly kind: 'missing'; readonly file: DiagnosticFile }
  | { readonly kind: 'unreadable'; readonly file: DiagnosticFile }
  | { readonly kind: 'readable'; readonly file: DiagnosticFile; readonly raw: string; readonly markers: readonly ProjectableMarker[] };

function diagnosticFiles(file: string): readonly DiagnosticFile[] {
  return [
    { path: file, removable: false },
    ...Array.from({ length: MAX_PENDING_MARKERS }, (_, slot) => ({
      path: `${file}.pending-${slot.toString().padStart(2, '0')}`,
      removable: true,
    })),
  ];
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

function parseProjectableMarkers(content: string): readonly ProjectableMarker[] {
  return content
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
}

function inspectDiagnostic(file: DiagnosticFile): InspectedDiagnostic {
  try {
    const raw = readUtf8RegularFileNoFollow(file.path, 512 * 1024).content;
    return { kind: 'readable', file, raw, markers: parseProjectableMarkers(raw) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing', file }
      : { kind: 'unreadable', file };
  }
}

/**
 * Projects the bounded descriptor-anchored diagnostics stream exactly once.
 * The writer alone rotates the base stream; fixed spill slots are deleted
 * only after their receipts commit, so Core never needs a pathname claim.
 */
export function materializeAgentConnectorGapMarkers(
  dataDir: string,
  db: SqliteDatabase,
  needsAttention: NeedsAttention,
  activityLog: ActivityLog,
): number {
  const file = join(dataDir, PLATFORM_DIAGNOSTICS_FILENAME);
  const inspected = diagnosticFiles(file).map(inspectDiagnostic);
  const readable = inspected.filter(
    (value): value is Extract<InspectedDiagnostic, { kind: 'readable' }> => value.kind === 'readable',
  );
  const failures = inspected.filter(
    (value): value is Extract<InspectedDiagnostic, { kind: 'unreadable' }> => value.kind === 'unreadable',
  );
  if (readable.length === 0 && failures.length === 0) {
    reconcileProjectionReceipts(db, new Set());
    return 0;
  }

  const projected = db.transaction(() => {
    const unseen: ProjectableMarker[] = [];
    for (const marker of [
      ...readable.flatMap((claim) => claim.markers),
      ...failures.map((claim) => projectionFailureMarker(claim.file.path)),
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

  const retainedMarkerIds = new Set<string>([
    ...readable.flatMap((claim) => claim.markers.map((marker) => marker.markerId)),
    ...failures.map((claim) => projectionFailureMarker(claim.file.path).markerId),
  ]);
  for (const claim of readable.filter(({ file: candidate }) => candidate.removable)) {
    try {
      removeUtf8RegularFileIfExact(claim.file.path, claim.raw);
      for (const marker of claim.markers) retainedMarkerIds.delete(marker.markerId);
    } catch {
      // The receipt stays until this exact spill is gone, preserving idempotency.
    }
  }
  reconcileProjectionReceipts(db, retainedMarkerIds);
  return projected;
}
