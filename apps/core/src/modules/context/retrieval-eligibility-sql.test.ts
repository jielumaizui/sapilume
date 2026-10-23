import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { retrievalEligibilityDecision } from './retrieval-eligibility-sql.js';

describe('canonical eligibility result continuation', () => {
  let db: Database.Database;
  let influenceReads: number;
  beforeEach(() => {
    db = new Database(':memory:');
    influenceReads = 0;
    db.function('observe_influence', (value: string) => {
      influenceReads++;
      return value;
    });
    db.exec(`CREATE TABLE policies (
      id TEXT PRIMARY KEY, influence TEXT, temporal_validity TEXT,
      effective_from_ms INTEGER, expires_at_ms INTEGER, decision TEXT
    )`);
  });
  afterEach(() => db.close());

  // Synthetic policy rows exercise actual SQLite CASE evaluation and bindings.
  const matrix = [
    ['a-denied', 'not-json', 'EFFECTIVE_DURING', 101, 100, 'DENY'],
    ['b-influence', '["REASONING"]', 'EFFECTIVE_DURING', 101, 100, null],
    ['c-future', '["RETRIEVAL"]', 'EFFECTIVE_DURING', 101, 100, null],
    ['d-expired', '["RETRIEVAL"]', 'EXPIRES_AT', null, 100, null],
    ['e-standing', '["RETRIEVAL"]', 'STANDING', null, null, null],
    ['f-from-inclusive', '["RETRIEVAL"]', 'EFFECTIVE_FROM', 100, null, null],
    ['g-expiry-exclusive', '["RETRIEVAL"]', 'EXPIRES_AT', null, 101, null],
  ];
  const from = `FROM (
    SELECT id, observe_influence(influence) AS allowed_influence_json,
      temporal_validity, effective_from_ms, expires_at_ms FROM policies
  ) AS revision LEFT JOIN policies AS exception ON exception.id=revision.id ORDER BY revision.id`;
  function seed() {
    const insert = db.prepare('INSERT INTO policies VALUES(?,?,?,?,?,?)');
    for (const row of matrix) insert.run(...row);
  }
  function select(deliveryScoped: boolean, eligibleResultSql?: string) {
    return db.prepare(`SELECT ${retrievalEligibilityDecision(deliveryScoped, eligibleResultSql)} AS classification ${from}`).all(100, 100);
  }

  it('keeps default text decisions, precedence and temporal endpoints unchanged', () => {
    seed();
    expect(select(true)).toEqual([
      { classification: 'DELIVERY_DENIED' },
      { classification: 'INFLUENCE_NOT_RETRIEVAL' },
      { classification: 'NOT_YET_EFFECTIVE' },
      { classification: 'TEMPORALLY_EXPIRED' },
      { classification: 'ELIGIBLE' },
      { classification: 'ELIGIBLE' },
      { classification: 'ELIGIBLE' },
    ]);
    expect(influenceReads).toBe(6);
  });

  it('evaluates the continuation once per eligible row after all rejection branches', () => {
    seed();
    let continuations = 0;
    db.function('eligible_bucket', () => {
      continuations++;
      return 2n;
    });
    expect(select(true, 'eligible_bucket()')).toEqual([
      { classification: 'DELIVERY_DENIED' },
      { classification: 'INFLUENCE_NOT_RETRIEVAL' },
      { classification: 'NOT_YET_EFFECTIVE' },
      { classification: 'TEMPORALLY_EXPIRED' },
      { classification: 2 },
      { classification: 2 },
      { classification: 2 },
    ]);
    expect(influenceReads).toBe(6);
    expect(continuations).toBe(3);
  });

  it('applies receiving-Agent denial only to delivery-scoped consumers', () => {
    db.prepare('INSERT INTO policies VALUES(?,?,?,?,?,?)').run('denied', '["RETRIEVAL"]', 'STANDING', null, null, 'DENY');
    expect(select(true, '3')).toEqual([{ classification: 'DELIVERY_DENIED' }]);
    expect(influenceReads).toBe(0);
    expect(select(false, '3')).toEqual([{ classification: 3 }]);
    expect(influenceReads).toBe(1);
    expect(select(false)).toEqual([{ classification: 'ELIGIBLE' }]);
  });

  it('preserves eligible-expression errors while rejected rows never execute that expression', () => {
    db.function('fail_eligible', () => {
      throw new Error('eligible expression failure');
    });
    db.prepare('INSERT INTO policies VALUES(?,?,?,?,?,?)').run('rejected', '[]', 'STANDING', null, null, null);
    expect(select(true, 'fail_eligible()')).toEqual([{ classification: 'INFLUENCE_NOT_RETRIEVAL' }]);
    db.prepare('UPDATE policies SET influence=?').run('["RETRIEVAL"]');
    expect(() => select(true, 'fail_eligible()')).toThrow('eligible expression failure');
    expect(db.inTransaction).toBe(false);
    expect(select(true, '0')).toEqual([{ classification: 0 }]);
    expect(select(true)).toEqual([{ classification: 'ELIGIBLE' }]);
  });
});
