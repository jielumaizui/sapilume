import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createUtf8RegularFileIfMissingOrExact, readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { z } from 'zod';
import type { DirectoryBindingRecord, DirectoryScanOperationRecord } from '../modules/source-evidence/source-directory-contract.js';
import type { DirectoryScanAnchor } from '../modules/source-evidence/source-directory-scan-anchor.js';
import type { ObservedFile } from '../modules/source-evidence/source-directory-scan-fs.js';
import { type NoFollowFileHandle, openDirectoryRegularFile } from './open-regular-file-no-follow.js';

export const SMB_WITNESS_DIRECTORY = '.sapilume-directory-witness';
const BYTES_LIMIT = 256 * 1024;
const BATCH = 96;
const Config = z.object({ rootPath: z.string(), mountSource: z.string().startsWith('//'), publicKey: z.string() }).strict();
const Envelope = z.object({ body: z.string(), signature: z.string() }).strict();
const SHA256 = z.string().regex(/^[a-f0-9]{64}$/u);
const Response = z.object({ id: z.uuid(), requestSha256: SHA256, rootIdentity: SHA256, results: z.array(z.string().max(2048).nullable()).max(BATCH) }).strict();

type Query = { readonly path: readonly string[]; readonly ino: string } | { readonly witness: string; readonly ino: string };

function rawPath(file: ObservedFile): string[] {
  const names = [file.leaf];
  for (let parent = file.parent; parent.parent !== null; parent = parent.parent) names.push(parent.name);
  return names.reverse();
}

async function inspectPinnedFile(handle: NoFollowFileHandle, file: ObservedFile): Promise<boolean> {
  const stats = await handle.statBigInt();
  return (
    stats.isFile() &&
    String(stats.dev) === file.dev &&
    String(stats.ino) === file.ino &&
    stats.size === BigInt(file.byteLength) &&
    String(stats.mtimeNs) === file.mtimeNs &&
    String(stats.ctimeNs) === file.ctimeNs &&
    String(stats.birthtimeNs) === file.birthtimeNs
  );
}

/** An administrator pins this server key for this mount's exact SMB principal and share. */
export function openSmbDirectoryWitness(
  mountSource: string,
  binding: DirectoryBindingRecord,
  operation: DirectoryScanOperationRecord,
  mountedDev: string,
  signal: AbortSignal,
) {
  const configuration = process.env['SAPILUME_DIRECTORY_SMB_WITNESS'];
  if (configuration === undefined) return null;
  const configured = Config.parse(JSON.parse(configuration));
  if (configured.rootPath !== binding.rootPath || configured.mountSource !== mountSource) return null;
  const key = createPublicKey(configured.publicKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('SMB directory witness requires an Ed25519 server key');
  const exchange = join(binding.rootPath, SMB_WITNESS_DIRECTORY);
  let rootIdentity = binding.smbRootIdentity;

  const request = async (queries: readonly Query[]): Promise<readonly (string | null)[]> => {
    signal.throwIfAborted();
    const id = randomUUID();
    const input = join(exchange, 'request');
    const parent = lstatSync(input, { bigint: true });
    if (!parent.isDirectory() || String(parent.dev) !== mountedDev) throw new Error('SMB witness request directory differs from the scan mount');
    const payload = JSON.stringify({ id, mountSource, bindingId: binding.bindingId, authorization: operation.authorizationGeneration, queries });
    if (Buffer.byteLength(payload) > BYTES_LIMIT || !createUtf8RegularFileIfMissingOrExact(join(input, id), payload, parent)) {
      throw new Error('SMB directory witness request publication failed');
    }
    const end = Math.min(operation.deadlineAtMs, Date.now() + 8000);
    while (Date.now() < end) {
      signal.throwIfAborted();
      let envelope: string;
      try {
        envelope = readUtf8RegularFileNoFollow(join(exchange, 'response', id), BYTES_LIMIT).content;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        await pause(75, undefined, { signal });
        continue;
      }
      const { body, signature } = Envelope.parse(JSON.parse(envelope));
      if (!verify(null, Buffer.from(body), key, Buffer.from(signature, 'base64'))) throw new Error('SMB directory witness signature differs');
      const response = Response.parse(JSON.parse(body));
      if (response.id !== id || response.requestSha256 !== createHash('sha256').update(payload).digest('hex') || response.results.length !== queries.length) {
        throw new Error('SMB directory witness response differs from the request');
      }
      if (rootIdentity !== undefined && response.rootIdentity !== rootIdentity) throw new Error('SMB directory witness root changed');
      rootIdentity = response.rootIdentity;
      return response.results;
    }
    throw new Error('SMB directory witness response deadline');
  };

  return {
    async bind() {
      await request([]);
      return rootIdentity!;
    },
    async observe(files: readonly ObservedFile[], anchor: DirectoryScanAnchor): Promise<ReadonlyMap<string, string>> {
      const witnesses = new Map<string, string>();
      for (let start = 0; start < files.length; start += BATCH) {
        const batch: Array<{ file: ObservedFile; handle: NoFollowFileHandle }> = [];
        try {
          for (const file of files.slice(start, start + BATCH)) {
            try {
              const handle = openDirectoryRegularFile(anchor.parent(file.parent).native, file.leaf, file);
              batch.push({ file, handle });
            } catch {
              // The ordinary mount must be able to open the same instance.
            }
          }
          const opened = [];
          for (const item of batch) {
            if (await inspectPinnedFile(item.handle, item.file)) opened.push(item);
          }
          if (opened.length === 0) continue;
          // A live SMB open pins the file server's inode while the provider captures its Btrfs handle.
          const results = await request(opened.map(({ file }) => ({ path: rawPath(file), ino: file.ino })));
          for (const [index, result] of results.entries()) {
            const { file, handle } = opened[index]!;
            if (result !== null && (await inspectPinnedFile(handle, file))) witnesses.set(file.relativePath, result);
          }
        } finally {
          await Promise.all(batch.map(({ handle }) => handle.close()));
        }
      }
      return witnesses;
    },
    async deleted(entries: readonly { readonly smbObjectWitness?: string | null; readonly entryIno: string | null; readonly relativePath: string }[]) {
      const deleted = new Set<string>();
      for (let start = 0; start < entries.length; start += BATCH) {
        const batch = entries.slice(start, start + BATCH).filter((entry) => entry.smbObjectWitness != null && entry.entryIno !== null);
        if (batch.length === 0) continue;
        const results = await request(batch.map((entry) => ({ witness: entry.smbObjectWitness!, ino: entry.entryIno! })));
        for (const [index, result] of results.entries()) {
          if (result === 'DELETED') deleted.add(batch[index]!.relativePath);
        }
      }
      return deleted;
    },
  };
}
