import { generateKeyPairSync } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { directoryScan } from '../../platform/directory-scan.js';
import { driveScans, harness } from '../../test-support/source-directory-test-harness.js';

const fixture = process.env['SAPILUME_MACOS_SMB_TEST_ROOT'];

it.runIf(process.platform === 'darwin' && fixture !== undefined)(
  'cleans only the original unlinked object after a real SMB disconnect and remount',
  { timeout: 120_000 },
  async () => {
    const work = fixture!;
    expect(basename(work)).toMatch(/^sapilume-smb-integrated[.]/u);
    const root = join(work, 'live-mount');
    const originalMount = statSync(root, { bigint: true });
    const handle = directoryScan.open(root, String(originalMount.dev), String(originalMount.ino));
    const mount = directoryScan.smbMount(handle);
    directoryScan.close(handle);
    expect(mount).toEqual({ source: '//seprobe@127.0.0.1:14555/sapilume', path: root });
    const configuration = { rootPath: root, mountSource: mount!.source, publicKey: readFileSync(join(work, 'public.pem'), 'utf8') };
    vi.stubEnv('SAPILUME_DIRECTORY_SMB_WITNESS', JSON.stringify(configuration));
    try {
      const first = harness();
      const { binding } = first.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
      const scan = async (instance: ReturnType<typeof harness>) => {
        const requested = instance.service.requestDirectoryScan({ bindingId: binding.bindingId });
        await driveScans(instance.sourceEvidence.directorySync);
        return instance.sourceEvidence.directorySync.scanOperation(requested.operationId);
      };
      const before = await scan(first);
      const originals = first.sourceEvidence.directorySync.directoryEntries(binding.bindingId).filter((row) => row.sourceId !== null);
      expect(before).toMatchObject({ state: 'COMPLETED', counts: { new: 4, missing: 0, unsupported: 1 } });
      expect(originals).toHaveLength(4);
      expect(originals.every((row) => typeof row.smbObjectWitness === 'string')).toBe(true);
      expect(first.sourceEvidence.directorySync.directoryBinding(binding.bindingId)?.smbRootIdentity).toMatch(/^[a-f0-9]{64}$/u);
      writeFileSync(
        join(work, 'first.json'),
        JSON.stringify({ before, enrolled: originals.map(({ relativePath, sourceId }) => ({ relativePath, sourceId })) }),
      );
      first.closeDatabase();

      const held = openSync(root, 'r');
      try {
        writeFileSync(join(work, 'first.ready'), 'ready');
        const until = Date.now() + 50_000;
        while (!existsSync(join(work, 'reconnected'))) {
          if (Date.now() > until) throw new Error('Network fixture did not reconnect');
          await pause(100);
        }
      } finally {
        closeSync(held);
      }

      const resumed = harness({ reopenDatabasePath: first.databasePath });
      const tombstones = () => resumed.database.all('SELECT target_key FROM dl_deletion_tombstones');
      const otherKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
      vi.stubEnv('SAPILUME_DIRECTORY_SMB_WITNESS', JSON.stringify({ ...configuration, publicKey: otherKey }));
      const rejected = await scan(resumed);
      expect(rejected).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0 } });
      expect(tombstones()).toEqual([]);

      vi.stubEnv('SAPILUME_DIRECTORY_SMB_WITNESS', JSON.stringify(configuration));
      const after = await scan(resumed);
      const repeat = await scan(resumed);
      const states = Object.fromEntries(
        originals.map(({ relativePath, sourceId }) => [relativePath, resumed.sourceEvidence.inspectSource(sourceId!)?.source.lifecycleState]),
      );
      writeFileSync(join(work, 'after.json'), JSON.stringify({ rejected, after, repeat, states, tombstones: tombstones() }));
      expect(after).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 1, gap: expect.any(Number) } });
      expect(states).toEqual({
        'hidden/keep.md': 'ACTIVE',
        'visible/alias.md': 'ACTIVE',
        'visible/delete.md': 'CONTENT_REMOVED',
        'visible/replace.md': 'ACTIVE',
      });
      expect(tombstones()).toEqual([{ target_key: originals.find(({ relativePath }) => relativePath === 'visible/delete.md')?.sourceId }]);
      expect(repeat).toMatchObject({ counts: { missing: 0 } });
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
