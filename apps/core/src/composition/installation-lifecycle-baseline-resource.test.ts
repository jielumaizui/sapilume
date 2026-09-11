import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import {
  acquireBaselineLegacyLockPair,
  finishResourceScope,
  releaseHeldResources,
  runBaselineDatabaseScope,
} from './installation-lifecycle-baseline-support.js';
import { acquireInstallerOperationLock } from './installer-operation-lock.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'baseline resource fixture cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('baseline resource scope', () => {
  it.skipIf(process.platform !== 'win32')('checks all resources after isHeld fails and preserves primary and cleanup error order', () => {
    const primary = new Error('baseline work failed');
    const identity = new Error('first lock identity rejected');
    const release = new Error('second lock release failed');
    const calls: string[] = [];
    const failures = releaseHeldResources([
      {
        isHeld: () => {
          calls.push('first-check');
          throw identity;
        },
        release: () => {
          throw new Error('unverified lock must not be released');
        },
      },
      null,
      {
        isHeld: () => {
          calls.push('second-check');
          return true;
        },
        release: () => {
          calls.push('second-release');
          throw release;
        },
      },
      {
        isHeld: () => {
          calls.push('third-check');
          return true;
        },
        release: () => {
          calls.push('third-release');
        },
      },
    ]);
    expect(calls).toEqual(['first-check', 'second-check', 'second-release', 'third-check', 'third-release']);
    expect(failures).toEqual([identity, release]);
    expect(() => finishResourceScope({ error: primary }, failures, 'baseline cleanup failed')).toThrow(
      expect.objectContaining({
        errors: [primary, identity, release],
      }),
    );
  });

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
    try {
      expect(reacquired.isHeld()).toBe(true);
    } finally {
      reacquired.release();
    }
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
