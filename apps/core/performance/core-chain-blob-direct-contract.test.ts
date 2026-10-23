import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { observeContentReads } from './core-chain-content-reads.js';
import { observeContext } from './core-chain-metrics.js';
import { createPerformanceCore, seedPerformanceCorpus, settlePerformanceMaintenance } from './core-chain-performance-fixture.js';

it('S08 full BLOB Core behavior and recovery', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-s08-full-blob-contract-'));
  let fixture = await createPerformanceCore();
  const events: unknown[] = [];
  const deliver = (turn: string) => {
    const receiver = fixture.agents.find((a) => a.agentType === 'codex')!;
    return receiver.connector.deliverContext(
      { ...receiver.native, nativeTurnId: turn, taskText: 'Orchard irrigation policy', cwdHint: null },
      receiver.secret,
      new AbortController().signal,
    );
  };
  const success = async (turn: string) => {
    const observation = observeContext(fixture, 1000),
      content = observeContentReads(fixture.core.stack.db);
    try {
      const result = await deliver(turn);
      expect(result.outcome).toBe('PREPARED');
      const { oracle, selectionCalls } = observation.read();
      expect(selectionCalls).toBe(1);
      const reads = content.read();
      expect(reads).toEqual({
        contentSqlCalls: 143,
        fullContentReadBytes: 568 * 1048576,
        returnedBlobBytes: 'getFullBlobRanges' in fixture.core.stack.db ? 142 * 512 : 568 * 1048576,
      });
      expect(fixture.transportCalls).toHaveLength(0);
      expect(fixture.core.stack.db.inTransaction).toBe(false);
      const stable = { outcome: result.outcome, contextText: result.contextText, oracle, reads };
      events.push({ step: turn, ...stable });
      return stable;
    } finally {
      content.close();
      observation.close();
    }
  };
  try {
    await seedPerformanceCorpus(fixture, 'S08');
    await settlePerformanceMaintenance(fixture);
    const db = fixture.core.stack.db;
    const hashes = [];
    for (let i = 0; i < 40; i++) {
      const row = db.get<{ sha256: string; payload: Buffer }>('SELECT sha256,payload FROM se_content_objects WHERE content_id=?', `perf-content-${i}`)!;
      expect(row.payload.byteLength).toBe(4 * 1048576);
      expect(createHash('sha256').update(row.payload).digest('hex')).toBe(row.sha256);
      hashes.push(row.sha256);
    }
    events.push({ step: 'full-content-hashes', hashes });
    const original = await success('functional-before');
    const beforePacks = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ct_context_packs')!.n;
    const reader: Pick<typeof db, 'get'> & { getFullBlob?: typeof db.get; getFullBlobRanges?: typeof db.get } = db as never;
    const key = reader.getFullBlobRanges ? 'getFullBlobRanges' : reader.getFullBlob ? 'getFullBlob' : 'get';
    const originalGet = reader[key]!;
    const ownRead = Object.getOwnPropertyDescriptor(reader, key);
    let injected = 0;
    const failure = Object.assign(new Error('S08_SYNTHETIC_READ_FAILURE'), { code: 'SQLITE_IOERR_READ' });
    Object.defineProperty(reader, key, {
      configurable: true,
      writable: true,
      value: function <T>(sql: string, ...args: Parameters<typeof originalGet> extends [string, ...infer R] ? R : never): T | undefined {
        if (/\bse_content_objects\b/.test(sql) && /\bpayload\b/.test(sql)) {
          injected++;
          throw failure;
        }
        return originalGet.call(db, sql, ...args) as T | undefined;
      },
    });
    try {
      const result = await deliver('functional-failed');
      expect(injected).toBe(1);
      expect(result.outcome).toBe('UNAVAILABLE');
      expect(result.contextText).toBeNull();
      expect(db.inTransaction).toBe(false);
      expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ct_context_packs')!.n).toBe(beforePacks);
      events.push({
        step: 'read-failure',
        outcome: result.outcome,
        contextText: result.contextText,
        injected,
        noCommittedPack: true,
        transactionReleased: true,
      });
    } finally {
      if (ownRead) Object.defineProperty(reader, key, ownRead);
      else Reflect.deleteProperty(reader, key);
    }
    expect(await success('functional-recovered')).toEqual(original);
    expect(db.pragmaValue('integrity_check')).toBe('ok');
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    const snapshot = join(directory, 'snapshot.sqlite');
    await fixture.close(snapshot);
    expect(existsSync(fixture.options.dataDir)).toBe(false);
    fixture = await createPerformanceCore(undefined, snapshot);
    await settlePerformanceMaintenance(fixture);
    expect(await success('functional-reopened')).toEqual(original);
    expect(fixture.core.stack.db.pragmaValue('integrity_check')).toBe('ok');
    expect(fixture.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally {
    await fixture.close();
    expect(existsSync(fixture.options.dataDir)).toBe(false);
    rmSync(directory, { recursive: true, force: true });
    events.push({ step: 'cleanup', removed: !existsSync(directory) });
    writeFileSync(process.env['SAPILUME_PERF_OUTPUT']!, JSON.stringify({ pageSize: Number(process.env['SAPILUME_S08_PAGE_SIZE']), events }, null, 2) + '\n', {
      flag: 'wx',
    });
  }
}, 120000);
