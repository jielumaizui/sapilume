import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const failures = vi.hoisted(() => ({
  primary: new Error('Windows SQLite initialization failed'),
  close: new Error('Windows SQLite initializer close failed'),
  closes: [] as string[],
  writerFailurePoint: 'shared' as 'shared' | 'temp-store',
}));

vi.mock('better-sqlite3', () => ({
  default: class FailingWindowsDatabase {
    readonly open = true;
    private readonly kind: 'writer' | 'readonly' | 'transient';

    constructor(_path: string, options?: { readonly?: boolean; fileMustExist?: boolean }) {
      this.kind = options?.readonly === true ? 'readonly' : options?.fileMustExist === true ? 'transient' : 'writer';
    }

    function(): this {
      return this;
    }

    aggregate(): this {
      return this;
    }

    loadExtension(): void {
      if (this.kind === 'readonly') throw failures.primary;
    }

    prepare(): { get: () => { version: string } } {
      return { get: () => ({ version: 'v0.1.9' }) };
    }

    pragma(source: string): number | string {
      if (source === 'page_count') return this.kind === 'writer' ? 1 : 0;
      if (source === 'foreign_keys = ON' && (this.kind !== 'writer' || failures.writerFailurePoint === 'shared')) throw failures.primary;
      if (source === 'temp_store = MEMORY' && this.kind === 'writer' && failures.writerFailurePoint === 'temp-store') throw failures.primary;
      if (source === 'temp_store') return 2;
      return 'wal';
    }

    close(): void {
      failures.closes.push(this.kind);
      throw failures.close;
    }
  },
}));

import { openWindowsDatabase, openWindowsTransientScratchDatabase } from './windows-sqlite-database.js';
import { openWindowsReadonlyDatabase } from './readonly-database.js';

function expectPrimaryPreserved(open: () => unknown, kind: string): void {
  let caught: unknown;
  try {
    open();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AggregateError);
  expect((caught as AggregateError).errors).toEqual([failures.primary, failures.close]);
  expect(failures.closes).toEqual([kind]);
}

describe('Windows SQLite opener initialization cleanup', () => {
  let directory: string;

  beforeEach(() => {
    failures.closes.length = 0;
    failures.writerFailurePoint = 'shared';
    directory = mkdtempSync(join(tmpdir(), 'sapilume-windows-sqlite-init-'));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('keeps the writer initializer failure ahead of its close failure', () => {
    expectPrimaryPreserved(() => openWindowsDatabase(join(directory, 'writer.db'), 5_000), 'writer');
  });

  it('keeps the Windows temp-store initializer failure ahead of its close failure', () => {
    failures.writerFailurePoint = 'temp-store';
    expectPrimaryPreserved(() => openWindowsDatabase(join(directory, 'writer.db'), 5_000), 'writer');
  });

  it('keeps the readonly initializer failure ahead of its close failure', () => {
    expectPrimaryPreserved(() => openWindowsReadonlyDatabase(join(directory, 'readonly.db'), 5_000), 'readonly');
  });

  it('keeps the transient initializer failure ahead of its close failure', () => {
    expectPrimaryPreserved(
      () =>
        openWindowsTransientScratchDatabase({
          filePath: join(directory, 'transient.db'),
          busyTimeoutMs: 5_000,
          maximumBytes: 4 * 1024,
        }),
      'transient',
    );
  });
});
