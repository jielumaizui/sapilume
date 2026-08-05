import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PLATFORM_DIAGNOSTICS_FILENAME,
  RUNTIME_DESCRIPTOR_FILENAME,
  RuntimeDescriptorSchema,
} from '@sapilume/contracts/runtime-descriptor';
import { MacosCodexPluginProbe } from '../platform/macos-codex-plugin-probe.js';
import { config } from '../config.js';

export interface DoctorReport {
  readonly coreRunning: boolean;
  readonly corePid: number | null;
  readonly port: number | null;
  readonly pluginInstalled: boolean | null;
  readonly pluginVersion: string | null;
  readonly mcpConfigured: boolean | null;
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
 * Offline-capable diagnostics: reports whether a core is running for this
 * data dir, the plugin facts probed from files, and the bridge's content-free
 * GapMarkers. It opens no SQLite database and mutates nothing.
 */
export async function runDoctor(dataDir: string): Promise<DoctorReport> {
  let corePid: number | null = null;
  let port: number | null = null;
  try {
    const descriptor = RuntimeDescriptorSchema.parse(
      JSON.parse(readFileSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME), 'utf8')),
    );
    try {
      process.kill(descriptor.pid, 0);
      // A reused pid is not proof: only a live liveness answer counts.
      const probe = await fetch(`http://127.0.0.1:${descriptor.port}/health/live`, {
        signal: AbortSignal.timeout(config.coreHealthProbeTimeoutMs.value),
      });
      if (probe.ok) {
        corePid = descriptor.pid;
        port = descriptor.port;
      }
    } catch {
      // stale descriptor or dead/reused pid: the core is not running
    }
  } catch {
    // no descriptor: core never ran here
  }

  // Read-only Codex plugin facts from files only; no SQLite, no Codex spawn.
  let pluginInstalled: boolean | null = null;
  let pluginVersion: string | null = null;
  let mcpConfigured: boolean | null = null;
  try {
    const pluginStatus = await new MacosCodexPluginProbe().probeCodexPlugin();
    if (pluginStatus.error === null) {
      pluginInstalled = pluginStatus.pluginInstalled;
      pluginVersion = pluginStatus.installedVersion;
      mcpConfigured = pluginStatus.mcpServerConfigured;
    }
  } catch {
    // plugin facts unavailable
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
    pluginInstalled,
    pluginVersion,
    mcpConfigured,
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
  if (report.pluginInstalled === null) {
    lines.push('connector plugin: unknown (probe unavailable)');
  } else {
    lines.push(
      report.pluginInstalled
        ? `connector plugin: installed (v${report.pluginVersion ?? 'unknown'}), MCP ${report.mcpConfigured ? 'configured' : 'not configured'}`
        : 'connector plugin: not installed',
    );
  }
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
