import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AgentConnectorGapMarkerSchema,
  type AgentConnectorGapMarker,
} from '@sapilume/contracts/agent-connector-contract';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import {
  ConnectorPathRejected,
  appendBoundedUtf8RegularFileNoFollow,
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
} from './safe-files.js';

const MAX_DIAGNOSTICS_BYTES = 256 * 1024;
const RETAINED_BYTES = 128 * 1024;
const MAX_PENDING_MARKERS = 64;

function spillGapMarker(file: string, line: string): boolean {
  const start = Number.parseInt(randomUUID().slice(0, 8), 16) % MAX_PENDING_MARKERS;
  for (let offset = 0; offset < MAX_PENDING_MARKERS; offset += 1) {
    const slot = (start + offset) % MAX_PENDING_MARKERS;
    try {
      createUtf8RegularFileIfMissingOrExact(
        `${file}.pending-${slot.toString().padStart(2, '0')}`,
        `${line}\n`,
      );
      return true;
    } catch (error) {
      if (!(error instanceof ConnectorPathRejected) || error.code !== 'CONNECTOR_PATH_CONTENT_MISMATCH') {
        throw error;
      }
    }
  }
  return false;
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
    try {
      appendBoundedUtf8RegularFileNoFollow(file, `${line}\n`, MAX_DIAGNOSTICS_BYTES, RETAINED_BYTES);
      return true;
    } catch (error) {
      if (error instanceof ConnectorPathRejected && error.code === 'CONNECTOR_PATH_BUSY') {
        return spillGapMarker(file, line);
      }
      throw error;
    }
  } catch {
    return false;
  }
}
