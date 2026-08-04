import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import type { ActivityLog } from './activity-log.js';
import type { NeedsAttention } from './needs-attention.js';

interface GapMarkerLike {
  atMs?: number;
  eventKind?: string;
  errorCode?: string;
}

/**
 * Projects bridge GapMarkers into Needs Attention. The source file is first
 * renamed aside (so markers written during the projection land in a fresh
 * file and are never lost), then parsed line by line — a truncated or
 * corrupt line is skipped, never fatal. Runs once at core startup and never
 * fails the boot.
 */
export function projectGapMarkers(
  dataDir: string,
  needsAttention: NeedsAttention,
  activityLog: ActivityLog,
): number {
  const file = join(dataDir, PLATFORM_DIAGNOSTICS_FILENAME);
  if (!existsSync(file)) {
    return 0;
  }
  const aside = `${file}.projecting`;
  try {
    renameSync(file, aside);
  } catch {
    return 0;
  }
  let markers: GapMarkerLike[] = [];
  try {
    markers = readFileSync(aside, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        try {
          return JSON.parse(line) as GapMarkerLike;
        } catch {
          return null;
        }
      })
      .filter((marker): marker is GapMarkerLike => marker !== null);
  } catch {
    return 0;
  }
  const valid = markers.filter((marker) => typeof marker.errorCode === 'string');
  if (valid.length === 0) {
    return 0;
  }
  const byError = new Map<string, number>();
  for (const marker of valid) {
    const code = marker.errorCode as string;
    byError.set(code, (byError.get(code) ?? 0) + 1);
  }
  const detail = [...byError.entries()].map(([code, count]) => `${code} ×${count}`).join(', ');
  needsAttention.open('CONNECTOR_GAP', 'codex', detail);
  activityLog.record('GAP_MARKERS_PROJECTED', 'connector', 'codex', detail);
  // The aside file is fully projected; remove it so the next startup does
  // not re-project and the bridge starts a fresh bounded log.
  try {
    rmSync(aside, { force: true });
  } catch {
    // leave it; the next projection overwrites
  }
  return valid.length;
}
