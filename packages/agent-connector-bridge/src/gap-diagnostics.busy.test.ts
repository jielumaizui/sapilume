import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fileWrites = vi.hoisted(() => ({
  append: vi.fn(),
  create: vi.fn(),
}));

vi.mock('./safe-files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./safe-files.js')>()),
  appendBoundedUtf8RegularFileNoFollow: fileWrites.append,
  createUtf8RegularFileIfMissingOrExact: fileWrites.create,
}));

import { appendAgentConnectorGapMarker } from './gap-diagnostics.js';
import { ConnectorPathRejected } from './safe-files.js';

let dataDir: string;
const marker = {
  agentType: 'codex',
  source: 'test-bridge',
  eventKind: 'USER_PROMPT_SUBMITTED',
  errorCode: 'CORE_UNREACHABLE',
};

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sapilume-gap-busy-'));
  fileWrites.append.mockReset();
  fileWrites.create.mockReset();
  fileWrites.append.mockImplementation((file: string) => {
    throw new ConnectorPathRejected('CONNECTOR_PATH_BUSY', file);
  });
});

afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

it('spills a content-free marker to the next vacant bounded slot', () => {
  fileWrites.create.mockImplementationOnce((file: string) => {
    throw new ConnectorPathRejected('CONNECTOR_PATH_CONTENT_MISMATCH', file);
  });
  expect(appendAgentConnectorGapMarker(dataDir, marker)).toBe(true);
  expect(fileWrites.create).toHaveBeenCalledTimes(2);
  for (const [file, line] of fileWrites.create.mock.calls) {
    expect(file).toMatch(/platform-diagnostics\.jsonl\.pending-\d{2}$/u);
    expect(JSON.parse(String(line))).toMatchObject(marker);
  }
});

it('reports no durable marker when all pending slots are occupied', () => {
  fileWrites.create.mockImplementation((file: string) => {
    throw new ConnectorPathRejected('CONNECTOR_PATH_CONTENT_MISMATCH', file);
  });
  expect(appendAgentConnectorGapMarker(dataDir, marker)).toBe(false);
  expect(fileWrites.create).toHaveBeenCalledTimes(64);
});

it('fails closed on a pending-slot error other than an occupied slot', () => {
  fileWrites.create.mockImplementation((file: string) => {
    throw new ConnectorPathRejected('CONNECTOR_PATH_SYMLINK', file);
  });
  expect(appendAgentConnectorGapMarker(dataDir, marker)).toBe(false);
  expect(fileWrites.create).toHaveBeenCalledTimes(1);
});
