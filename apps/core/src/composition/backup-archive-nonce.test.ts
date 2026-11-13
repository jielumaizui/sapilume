import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { restoreBackupArchiveToFile, writeBackupArchive } from './backup-archive.js';

const nonceSource = vi.hoisted(() => ({ calls: 0, uniqueAt: 0 }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomBytes(size: number) {
      if (size !== 12) return actual.randomBytes(size);
      nonceSource.calls += 1;
      // Keep the original infinite-loop mutant finite without accepting it.
      if (nonceSource.calls > 40) throw new Error('fixture nonce generator safety bound');
      return Buffer.alloc(size, nonceSource.calls === nonceSource.uniqueAt ? 1 : 0);
    },
  };
});
const roots: string[] = [];
afterEach(() => {
  nonceSource.calls = 0;
  nonceSource.uniqueAt = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-backup-nonce-'));
  roots.push(root);
  const input = {
    key: Buffer.alloc(32, 7),
    databasePath: join(root, 'source.db'),
    archivePath: join(root, 'archive.sapbk'),
    manifest: {
      schemaVersion: 1,
      createdAtMs: 1_760_000_000_000,
      installationId: 'synthetic-nonce-bound',
      inventory: { sources: 0, sourceRevisions: 0, cognitions: 0, pendingOwnerWork: 0, deletionTombstones: 0, dataUseGrants: 0 },
    },
  };
  writeFileSync(input.databasePath, Buffer.alloc(512, 9));
  return { input, restored: join(root, 'restored.db') };
}

it.each([3, 33])('retries collisions and authenticates an exact restore when the unique nonce arrives at call %i', async (uniqueAt) => {
  nonceSource.uniqueAt = uniqueAt;
  const { input, restored } = fixture();
  const written = await writeBackupArchive(input);
  expect(nonceSource.calls).toBe(uniqueAt);
  const manifest = await restoreBackupArchiveToFile({ key: input.key, archivePath: input.archivePath, databasePath: restored, maxSchemaVersion: 1 });
  expect(manifest).toEqual(written);
  expect(readFileSync(restored)).toEqual(readFileSync(input.databasePath));
});

it('terminates repeated nonce collisions and closes both actual file handles without a successful archive', async () => {
  const { input } = fixture();
  const closed: string[] = [];
  await expect(
    writeBackupArchive(input, {
      closeHandle: async (handle, owner) => {
        closed.push(owner);
        await handle.close();
        expect(handle.fd).toBe(-1);
      },
    }),
  ).rejects.toMatchObject({ code: 'BACKUP_ARCHIVE_INVALID', message: expect.stringContaining('unique archive nonce generation exhausted') });
  expect(nonceSource.calls).toBe(33);
  expect(closed).toEqual(['source', 'destination']);
  expect(readFileSync(input.databasePath)).toEqual(Buffer.alloc(512, 9));
  await expect(
    restoreBackupArchiveToFile({ key: input.key, archivePath: input.archivePath, databasePath: join(roots[0]!, 'incomplete.db'), maxSchemaVersion: 1 }),
  ).rejects.toThrow();
});
