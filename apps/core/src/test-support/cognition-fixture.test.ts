import { describe, expect, it } from 'vitest';
import { type CognitionFixtureDatabase, type CognitionFixtureRepository, seedCognitionFixtures } from './cognition-fixture.mjs';

describe('cognition fixture owner', () => {
  it('seeds the whole batch in exactly one transaction with canonical cognition facts', () => {
    const transactionEvents: string[] = [];
    const runCalls: [string, ...unknown[]][] = [];
    let transactionCount = 0;
    const database: CognitionFixtureDatabase = {
      run(sql, ...parameters) {
        runCalls.push([sql, ...parameters]);
        return { changes: 1, lastInsertRowid: 1 };
      },
      transaction(operation) {
        transactionCount += 1;
        transactionEvents.push('begin');
        const result = operation();
        transactionEvents.push('commit');
        return result;
      },
    };
    const commits: Parameters<CognitionFixtureRepository['insertCognitionWithFirstRevision']>[0][] = [];
    const repository: CognitionFixtureRepository = {
      insertCognitionWithFirstRevision(record) {
        commits.push(record);
      },
    };

    seedCognitionFixtures({
      database,
      repository,
      cognitions: [
        {
          cognitionId: 'cognition-a',
          revisionId: 'revision-a',
          statement: 'first fixture statement',
          basisSpanRefs: [{ evidenceSpanId: 'span-a', sourceRevisionId: 'source-revision-a', sourceId: 'source-a' }],
          createdAtMs: 11,
        },
        { cognitionId: 'cognition-b', statement: 'second fixture statement', createdAtMs: 12 },
      ],
    });

    expect(transactionCount).toBe(1);
    expect(transactionEvents).toEqual(['begin', 'commit']);
    expect(runCalls).toHaveLength(4);
    expect(runCalls[0]?.[0]).toContain('INSERT INTO cg_triggers');
    expect(runCalls[0]?.slice(1)).toEqual(['trigger-cognition-a']);
    expect(runCalls[1]?.slice(1)).toEqual(['operation-cognition-a', 'trigger-cognition-a', 'sha256:cognition-fixture-cognition-a']);
    expect(commits).toEqual([
      {
        cognitionId: 'cognition-a',
        revisionId: 'revision-a',
        statement: 'first fixture statement',
        type: 'WorldClaim',
        applicability: {
          summary: 'cognition fixture',
          activities: [],
          objects: [],
          toolsTechnologies: [],
          environments: [],
          audiences: [],
        },
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0.1,
        assertion: 'AUTO_DERIVED',
        createdByOperationId: 'operation-cognition-a',
        basisSpanRefs: [{ evidenceSpanId: 'span-a', sourceRevisionId: 'source-revision-a', sourceId: 'source-a', ordinal: 0 }],
        createdAtMs: 11,
      },
      {
        cognitionId: 'cognition-b',
        revisionId: 'revision-cognition-b',
        statement: 'second fixture statement',
        type: 'WorldClaim',
        applicability: {
          summary: 'cognition fixture',
          activities: [],
          objects: [],
          toolsTechnologies: [],
          environments: [],
          audiences: [],
        },
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0.1,
        assertion: 'AUTO_DERIVED',
        createdByOperationId: 'operation-cognition-b',
        basisSpanRefs: [],
        createdAtMs: 12,
      },
    ]);
  });
});
