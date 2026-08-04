import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/connector-contract';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';

/**
 * PlatformDiagnostics GapMarker (plan §4.2): a bounded, content-free marker
 * the stateless bridge writes when core cannot accept or evaluate an event.
 * It records time, event kind, error type and contract version only — never
 * prompts, native identities, digests or reversible summaries. Core projects
 * these into Needs Attention when it recovers (F0-09).
 */
export interface GapMarker {
  readonly atMs: number;
  readonly source: 'codex-hook-bridge';
  readonly eventKind: string;
  readonly errorCode: string;
  readonly contractVersion: number;
}

const DIAGNOSTICS_FILE = PLATFORM_DIAGNOSTICS_FILENAME;
const MAX_DIAGNOSTICS_BYTES = 256 * 1024;
const RETAINED_BYTES = 128 * 1024;

export function appendGapMarker(
  dataDir: string,
  marker: Omit<GapMarker, 'atMs' | 'source' | 'contractVersion'>,
): void {
  const file = join(dataDir, DIAGNOSTICS_FILE);
  const line = JSON.stringify({
    atMs: Date.now(),
    source: 'codex-hook-bridge',
    eventKind: marker.eventKind,
    errorCode: marker.errorCode,
    contractVersion: CONNECTOR_CONTRACT_VERSION,
  });
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file, `${line}\n`, { encoding: 'utf8', flag: 'a' });
  } catch {
    return; // diagnostics must never break the bridge
  }
  rotateIfNeeded(file);
}

function rotateIfNeeded(file: string): void {
  try {
    if (statSync(file).size <= MAX_DIAGNOSTICS_BYTES) {
      return;
    }
    const content = readFileSync(file, 'utf8');
    const retained = content.slice(content.length - RETAINED_BYTES);
    const firstNewline = retained.indexOf('\n');
    const trimmed = firstNewline >= 0 ? retained.slice(firstNewline + 1) : retained;
    writeFileSync(`${file}.tmp`, trimmed, { encoding: 'utf8', flag: 'w' });
    renameSync(`${file}.tmp`, file);
  } catch {
    // rotation failure leaves the log as-is; never break the bridge
  }
}

