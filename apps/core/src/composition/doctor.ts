import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PLATFORM_DIAGNOSTICS_FILENAME,
  RUNTIME_DESCRIPTOR_FILENAME,
  RuntimeDescriptorSchema,
} from '@sapilume/contracts/runtime-descriptor';

export interface DoctorReport {
  readonly coreRunning: boolean;
  readonly corePid: number | null;
  readonly port: number | null;
  readonly gapMarkerCount: number;
  readonly recentGapMarkers: Array<{
    atMs: number;
    eventKind: string;
    errorCode: string;
  }>;
}

const DIAGNOSTICS_FILE = PLATFORM_DIAGNOSTICS_FILENAME;
const RECENT_LIMIT = 5;

/**
 * Offline-capable diagnostics (F0-06 minimal form): reports whether a core is
 * running for this data dir and surfaces the bridge's content-free
 * GapMarkers. It opens no SQLite database and mutates nothing; the fuller
 * repair surface arrives with F0-09.
 */
export function runDoctor(dataDir: string): DoctorReport {
  let corePid: number | null = null;
  let port: number | null = null;
  try {
    const descriptor = RuntimeDescriptorSchema.parse(
      JSON.parse(readFileSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME), 'utf8')),
    );
    try {
      process.kill(descriptor.pid, 0);
      corePid = descriptor.pid;
      port = descriptor.port;
    } catch {
      // stale descriptor: the core is not running
    }
  } catch {
    // no descriptor: core never ran here
  }

  const markers: Array<{ atMs: number; eventKind: string; errorCode: string }> = [];
  try {
    for (const line of readFileSync(join(dataDir, DIAGNOSTICS_FILE), 'utf8').split('\n')) {
      if (line.trim().length === 0) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as {
          atMs?: number;
          eventKind?: string;
          errorCode?: string;
        };
        if (
          typeof parsed.atMs === 'number' &&
          typeof parsed.eventKind === 'string' &&
          typeof parsed.errorCode === 'string'
        ) {
          markers.push({ atMs: parsed.atMs, eventKind: parsed.eventKind, errorCode: parsed.errorCode });
        }
      } catch {
        // skip malformed lines
      }
    }
  } catch {
    // no diagnostics file: no recorded gaps
  }

  return {
    coreRunning: corePid !== null,
    corePid,
    port,
    gapMarkerCount: markers.length,
    recentGapMarkers: markers.slice(-RECENT_LIMIT),
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(
    report.coreRunning
      ? `core: running (pid ${report.corePid}, port ${report.port})`
      : 'core: not running',
  );
  if (report.gapMarkerCount === 0) {
    lines.push('connector gaps: none recorded');
  } else {
    lines.push(`connector gaps: ${report.gapMarkerCount} recorded (no content was stored)`);
    for (const marker of report.recentGapMarkers) {
      lines.push(
        `  - ${new Date(marker.atMs).toISOString()} ${marker.eventKind} ${marker.errorCode}`,
      );
    }
    if (report.gapMarkerCount > report.recentGapMarkers.length) {
      lines.push(`  … and ${report.gapMarkerCount - report.recentGapMarkers.length} earlier`);
    }
  }
  return lines.join('\n');
}
