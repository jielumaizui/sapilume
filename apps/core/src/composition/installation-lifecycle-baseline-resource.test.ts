import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import { acquireBaselineLegacyLockPair, runBaselineDatabaseScope } from './installation-lifecycle-baseline-support.js';
import { acquireInstallerOperationLock } from './installer-operation-lock.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('baseline resource scope', () => {
  it('releases the Core lock when the installer lock acquisition fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-baseline-lock-scope-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    mkdirSync(dataDir);
    const blocker = acquireInstallerOperationLock(dataDir);
    try {
      expect(() => acquireBaselineLegacyLockPair(dataDir)).toThrow();
    } finally {
      blocker.release();
    }
    const reacquired = acquireCoreInstanceLock(dataDir);
    expect(reacquired.isHeld()).toBe(true);
    reacquired.release();
  });

  it('keeps the second acquisition failure first when releasing the first lock also fails', () => {
    const primary = new Error('second lock rejected');
    const cleanup = new Error('first lock release rejected');
    let thrown: unknown;
    try {
      acquireBaselineLegacyLockPair('C:\\baseline-test', {
        acquireCore: () =>
          ({
            isHeld: () => true,
            release: () => {
              throw cleanup;
            },
          }) as never,
        acquireInstaller: () => {
          throw primary;
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([primary, cleanup]);
  });

  it('closes an opened database when later directory work fails and preserves both errors', async () => {
    const primary = new Error('backup directory read rejected');
    const cleanup = new Error('database close rejected');
    let closes = 0;
    let thrown: unknown;
    try {
      await runBaselineDatabaseScope(
        {
          close: () => {
            closes += 1;
            throw cleanup;
          },
        },
        async () => {
          throw primary;
        },
      );
    } catch (error) {
      thrown = error;
    }
    expect(closes).toBe(1);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([primary, cleanup]);
  });
});
