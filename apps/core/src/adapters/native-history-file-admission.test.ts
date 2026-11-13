import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe.runIf(process.platform !== 'win32')('native history existing-leaf admission', () => {
  for (const operation of ['cline-manifest', 'cline-messages', 'claude']) {
    it.each(['regular', 'fifo', 'cancelled', 'expired'])(`${operation} preserves the actual reader contract for %s`, (kind) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'sur04-history-')));
      try {
        const child = fileURLToPath(new URL('../../../../tests/fixtures/posix-file-admission.mjs', import.meta.url));
        const result = spawnSync(process.execPath, [child, JSON.stringify({ history: true, root, operation, kind })], {
          encoding: 'utf8',
          timeout: 700,
          killSignal: 'SIGKILL',
          maxBuffer: 64 * 1024,
        });
        expect(result.stdout, result.stderr).toContain('ENTER\n');
        expect(result.error, result.stderr).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('"realBuiltHistoryOwner":true');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
