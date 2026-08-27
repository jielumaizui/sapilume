import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute } from 'node:path';
import { OfficeParseInvalid, OfficeParseNoTextLayer, parseOfficeBlocks } from './office-worker-parsers.js';
import {
  assembleOfficeCanonical,
  ipcBytes,
  OFFICE_LOCATOR_MAX_BYTES,
  OFFICE_WORKER_IPC_MAX_BYTES,
  type OfficeParseWarning,
  OfficeWorkerRequestSchema,
  type OfficeWorkerResponse,
} from './office-worker-protocol.js';

/**
 * Bounded office parser child (P2-01B). Only this entry imports the parsing
 * libraries; the main-process bundle never does. Bytes cross the boundary as
 * staged temp files — IPC carries paths, hashes, counts and the typed outcome
 * only. The launcher enforces deny-by-default Node permissions: this process
 * receives one private staging directory and immutable runtime code, with no
 * network/child/worker/addon/FFI/WASI capability.
 */
if (typeof process.send !== 'function') process.exit(64);
let busy = false;
const workerGenerationValue = process.env['SAPILUME_OFFICE_GENERATION'];
if (workerGenerationValue !== undefined) {
  const workerGeneration = Number(workerGenerationValue);
  if (
    !Number.isSafeInteger(workerGeneration) ||
    workerGeneration < 1 ||
    process.env['SAPILUME_OFFICE_LOCATOR_MAX_BYTES'] !== String(OFFICE_LOCATOR_MAX_BYTES) ||
    process.env['SAPILUME_OFFICE_PDFJS_INLINE_WORKER'] !== '1'
  ) {
    process.exit(64);
  }
  process.send({ kind: 'READY', generation: workerGeneration });
}

function validStagedPath(path: string, prefix: 'in-' | 'out-' | 'loc-'): boolean {
  const stagingDir = process.env['SAPILUME_OFFICE_STAGING_DIR'];
  return stagingDir !== undefined && isAbsolute(path) && dirname(path) === stagingDir && basename(path).startsWith(prefix);
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function respond(response: OfficeWorkerResponse): void {
  if (ipcBytes(response) > OFFICE_WORKER_IPC_MAX_BYTES) process.exit(66);
  busy = false;
  process.send?.(response, (error) => {
    if (error !== null) process.exit(67);
  });
}

type OfficeWorkerOutcome =
  | {
      outcome: 'PARSED';
      canonicalSha256: string;
      canonicalByteLength: number;
      locatorSha256: string;
      locatorCount: number;
      warnings: OfficeParseWarning[];
    }
  | { outcome: 'INVALID'; errorCode: 'SOURCE_FILE_IMPORT_INVALID'; detail: string }
  | { outcome: 'UNSUPPORTED'; errorCode: 'SOURCE_FILE_NO_TEXT_LAYER' };

async function handle(request: {
  parserId: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'html';
  inputPath: string;
  outputPath: string;
  locatorPath: string;
  inputSha256: string;
}): Promise<OfficeWorkerOutcome> {
  if (!validStagedPath(request.inputPath, 'in-') || !validStagedPath(request.outputPath, 'out-') || !validStagedPath(request.locatorPath, 'loc-')) {
    throw new OfficeParseInvalid('the staged paths are outside the worker capability root');
  }
  const bytes = await readFile(request.inputPath);
  if (sha256(bytes) !== request.inputSha256) {
    throw new OfficeParseInvalid('the staged input digest does not match the request');
  }
  const parsed = await parseOfficeBlocks(request.parserId, bytes);
  const assembly = assembleOfficeCanonical(parsed.blocks, parsed.warnings);
  if (assembly.outcome === 'EMPTY') {
    throw new OfficeParseInvalid('the file contains no importable text');
  }
  if (assembly.outcome === 'TOO_LARGE') {
    throw new OfficeParseInvalid('the canonical text exceeds the 64 MiB budget');
  }
  const locatorLimit = process.env['SAPILUME_OFFICE_LOCATOR_MAX_BYTES'];
  if (locatorLimit !== undefined && assembly.locators.byteLength > Number(locatorLimit)) {
    throw new OfficeParseInvalid('the native locator sidecar exceeds the 64 MiB budget');
  }
  await writeFile(request.outputPath, assembly.canonical, { flag: 'wx' });
  await writeFile(request.locatorPath, assembly.locators, { flag: 'wx' });
  return {
    outcome: 'PARSED',
    canonicalSha256: sha256(assembly.canonical),
    canonicalByteLength: assembly.canonical.byteLength,
    locatorSha256: sha256(assembly.locators),
    locatorCount: parsed.blocks.length,
    warnings: assembly.warnings,
  };
}

process.on('message', (message: unknown) => {
  if (busy || ipcBytes(message) > OFFICE_WORKER_IPC_MAX_BYTES) process.exit(65);
  const parsed = OfficeWorkerRequestSchema.safeParse(message);
  if (!parsed.success) process.exit(65);
  busy = true;
  const { requestId, generation } = parsed.data;
  handle(parsed.data)
    .then((result) => respond({ kind: 'RESULT', requestId, generation, ...result }))
    .catch((error: unknown) => {
      if (error instanceof OfficeParseNoTextLayer) {
        respond({
          kind: 'RESULT',
          requestId,
          generation,
          outcome: 'UNSUPPORTED',
          errorCode: 'SOURCE_FILE_NO_TEXT_LAYER',
        });
        return;
      }
      const detail = error instanceof OfficeParseInvalid ? error.detail : error instanceof Error ? error.name : 'unreadable file';
      respond({
        kind: 'RESULT',
        requestId,
        generation,
        outcome: 'INVALID',
        errorCode: 'SOURCE_FILE_IMPORT_INVALID',
        detail: detail.slice(0, 512),
      });
    });
});

const close = (): void => process.exit(0);
process.once('SIGTERM', close);
process.once('disconnect', close);
