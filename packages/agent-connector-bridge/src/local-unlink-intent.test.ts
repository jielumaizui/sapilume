import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { secureNativeFiles } from './secure-native-files.js';

it.runIf(process.platform === 'darwin').each(['REMOVE', 'INTENT_FAILED', 'REPLACED'] as const)(
  'binds the actual local unlink to its synchronous intent: %s',
  (scenario) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sapilume-local-unlink-intent-')));
    const path = join(root, 'identity');
    writeFileSync(path, 'owned');
    const parent = statSync(root, { bigint: true });
    const file = statSync(path, { bigint: true });
    let witnessed = false;
    const publish = (witness: unknown) => {
      expect(readFileSync(path, 'utf8')).toBe('owned');
      expect(witness).toEqual({
        kind: 'DARWIN_APFS_UNLINK_V1',
        path,
        parentDev: String(parent.dev),
        parentIno: String(parent.ino),
        fileDev: String(file.dev),
        fileIno: String(file.ino),
      });
      witnessed = true;
      if (scenario === 'INTENT_FAILED') throw new Error('INTENT_PUBLICATION_FAILED');
      if (scenario === 'REPLACED') {
        renameSync(path, join(root, 'original'));
        writeFileSync(path, 'foreign');
      }
    };
    try {
      const remove = () => Reflect.apply(secureNativeFiles.removeFileIfExact, secureNativeFiles, [path, 'owned', publish]);
      if (scenario === 'REMOVE') {
        remove();
        expect(existsSync(path)).toBe(false);
      } else {
        expect(remove).toThrow(scenario === 'INTENT_FAILED' ? 'INTENT_PUBLICATION_FAILED' : 'CONNECTOR_PATH_CHANGED');
        expect(readFileSync(path, 'utf8')).toBe(scenario === 'INTENT_FAILED' ? 'owned' : 'foreign');
      }
      expect(witnessed).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
