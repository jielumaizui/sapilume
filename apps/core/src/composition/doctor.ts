import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  PLATFORM_DIAGNOSTICS_FILENAME,
  RUNTIME_DESCRIPTOR_FILENAME,
  RuntimeDescriptorSchema,
} from '@sapilume/contracts/runtime-descriptor';
import { MacosCodexPluginProbe } from '../platform/macos-codex-plugin-probe.js';
import { config } from '../config.js';
import { verifyCoreLiveness } from '../support/core-liveness.js';
import { defaultCodexBridgeMainPath } from './paths.js';

export interface DoctorReport {
  readonly coreRunning: boolean;
  readonly corePid: number | null;
  readonly port: number | null;
  readonly coreError: string | null;
  readonly pluginInstalled: boolean | null;
  readonly pluginVersion: string | null;
  readonly mcpConfigured: boolean | null;
  readonly pluginError: string | null;
  readonly gapMarkerCount: number;
  /** Non-null means the raw gap inventory was only partially observable. */
  readonly gapMarkerError: string | null;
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
  let coreError: string | null = null;
  try {
    const descriptor = RuntimeDescriptorSchema.parse(
      JSON.parse(readFileSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME), 'utf8')),
    );
    try {
      process.kill(descriptor.pid, 0);
      // A reused pid is not proof: only a live liveness answer counts.
      await verifyCoreLiveness({
        port: descriptor.port,
        runtimeId: descriptor.runtimeId,
        timeoutMs: config.coreHealthProbeTimeoutMs.value,
      });
      corePid = descriptor.pid;
      port = descriptor.port;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        coreError = `core runtime could not be verified: ${errorMessage(error)}`;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      coreError = `runtime descriptor is unreadable or invalid: ${errorMessage(error)}`;
    }
  }

  // Read-only Codex plugin facts from files only; no SQLite, no Codex spawn.
  let pluginInstalled: boolean | null = null;
  let pluginVersion: string | null = null;
  let mcpConfigured: boolean | null = null;
  let pluginError: string | null = null;
  try {
    const pluginStatus = await new MacosCodexPluginProbe(undefined, {
      nodePath: process.execPath,
      bridgeMainPath: defaultCodexBridgeMainPath,
    }).probeCodexPlugin();
    if (pluginStatus.error === null) {
      pluginInstalled = pluginStatus.pluginInstalled;
      pluginVersion = pluginStatus.installedVersion;
      mcpConfigured = pluginStatus.mcpServerConfigured;
    } else {
      pluginError = pluginStatus.error;
    }
  } catch (error) {
    pluginError = errorMessage(error);
  }

  const markers: Array<{ atMs: number; eventKind: string; errorCode: string }> = [];
  const gapErrors: string[] = [];
  let diagnosticFiles: string[] = [];
  try {
    diagnosticFiles = readdirSync(dataDir)
      .filter(
        (name) =>
          name === DIAGNOSTICS_FILE ||
          name === `${DIAGNOSTICS_FILE}.projecting` ||
          name === `${DIAGNOSTICS_FILE}.tmp` ||
          name.startsWith(`${DIAGNOSTICS_FILE}.projecting-`) ||
          name.startsWith(`${DIAGNOSTICS_FILE}.pending-`) ||
          name.startsWith(`${DIAGNOSTICS_FILE}.tmp-`),
      )
      .map((name) => join(dataDir, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      gapErrors.push(`gap inventory directory unreadable: ${errorMessage(error)}`);
    }
  }
  for (const path of diagnosticFiles) {
    let lines: string[];
    try {
      lines = readFileSync(path, 'utf8').split('\n');
    } catch (error) {
      gapErrors.push(`gap file unreadable (${path}): ${errorMessage(error)}`);
      continue;
    }
    for (const line of lines) {
      if (line.trim().length === 0) continue;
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
        } else {
          markers.push({ atMs: 0, eventKind: 'UNKNOWN', errorCode: 'GAP_MARKER_CORRUPT' });
        }
      } catch {
        markers.push({ atMs: 0, eventKind: 'UNKNOWN', errorCode: 'GAP_MARKER_CORRUPT' });
      }
    }
  }

  return {
    coreRunning: corePid !== null,
    corePid,
    port,
    coreError,
    pluginInstalled,
    pluginVersion,
    mcpConfigured,
    pluginError,
    gapMarkerCount: markers.length,
    gapMarkerError: gapErrors.length === 0 ? null : gapErrors.join('; '),
    recentGapMarkers: markers.slice(-RECENT_LIMIT),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(report.coreRunning
    ? `core: running (pid ${report.corePid}, port ${report.port})`
    : report.coreError === null
      ? 'core: not running'
      : `core: unknown/unhealthy (${report.coreError})`);
  if (report.pluginInstalled === null) {
    lines.push(
      report.pluginError === null
        ? 'connector plugin: unknown (probe unavailable)'
        : `connector plugin: unknown (${report.pluginError})`,
    );
  } else {
    lines.push(
      report.pluginInstalled
        ? `connector plugin: installed (v${report.pluginVersion ?? 'unknown'}), MCP ${report.mcpConfigured ? 'configured' : 'not configured'}`
        : 'connector plugin: not installed',
    );
  }
  if (report.gapMarkerError !== null) {
    lines.push(
      report.gapMarkerCount === 0
        ? `connector gaps: unknown (${report.gapMarkerError})`
        : `connector gaps: ${report.gapMarkerCount} readable, additional records unavailable (${report.gapMarkerError})`,
    );
  } else if (report.gapMarkerCount === 0) {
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
