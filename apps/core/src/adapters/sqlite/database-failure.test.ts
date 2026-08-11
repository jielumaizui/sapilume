import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const driverSpies = vi.hoisted(() => ({ close: vi.fn() }));

vi.mock('better-sqlite3', () => ({
  default: class FailingDatabase {
    readonly open = true;

    function(): this {
      return this;
    }

    aggregate(): this {
      return this;
    }

    pragma(source: string): string {
      if (source === 'foreign_keys = ON') {
        throw new Error('pragma initialization failed');
      }
      return 'wal';
    }

    close(): void {
      driverSpies.close();
    }
  },
}));

import { openDatabase } from './database.js';

describe('sqlite adapter initialization failure', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-sqlite-failure-'));
    driverSpies.close.mockClear();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('closes an opened driver when pragma initialization fails', () => {
    expect(() => openDatabase(join(dir, 'test.db'), 5_000)).toThrow(
      /pragma initialization failed/,
    );
    expect(driverSpies.close).toHaveBeenCalledOnce();
  });
});
