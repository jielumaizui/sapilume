import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  canonicalDataUseScopeJson,
  DataUseScopeSchema,
  dataUseScopeAllAny,
  exactDataUseScope,
  GrantDataUseCommandSchema,
  parseDataUseScopeJson,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ActivityLog } from '../../support/activity-log.js';
import { NeedsAttention } from '../../support/needs-attention.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { openMigratedFixtureDatabase } from '../../test-support/migrated-database-fixture.js';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import { SqliteDataLifecycleRepository } from './data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];
const MODEL_DESTINATION_FINGERPRINT = `sha256:${'d'.repeat(64)}`;

function modelScope(
  input: { operation?: string; provider?: string; profileGeneration?: number; modelRole?: string; modelPurpose?: string; destinationFingerprint?: string } = {},
) {
  return exactDataUseScope({
    operation: input.operation ?? 'operation-1',
    processingLocation: 'REMOTE',
    provider: input.provider ?? 'provider-1',
    profileGeneration: input.profileGeneration ?? 2,
    modelRole: input.modelRole ?? 'LLM',
    modelPurpose: input.modelPurpose ?? 'COGNITION_INTERPRETATION',
    destinationFingerprint: input.destinationFingerprint ?? MODEL_DESTINATION_FINGERPRINT,
  });
}

function harness(
  options: { failFirstSourceCleanup?: boolean; partialFirstSourceCleanup?: boolean; maxAttempts?: number; onFailureStateChange?: () => void } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-lifecycle-'));
  directories.push(directory);
  const database = openMigratedFixtureDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  const dataLifecycleRepository = new SqliteDataLifecycleRepository(database, new ReadModelStore(database));
  const dataLifecycle = new DataLifecycle(dataLifecycleRepository);
  const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, new ReadModelStore(database)), dataLifecycle);
  let cleanupAttempts = 0;
  const sourceDeletionParticipant =
    options.failFirstSourceCleanup === true || options.partialFirstSourceCleanup === true
      ? {
          participantName: sourceEvidence.participantName,
          applySourceDeletion: (operation: Parameters<SourceEvidence['applySourceDeletion']>[0]) => {
            cleanupAttempts += 1;
            if (cleanupAttempts === 1) {
              if (options.failFirstSourceCleanup === true) throw new Error('synthetic source cleanup failure');
              return false;
            }
            return sourceEvidence.applySourceDeletion(operation);
          },
        }
      : sourceEvidence;
  dataLifecycle.attachSourceDeletion({
    participants: [sourceDeletionParticipant],
    retryPolicy: { maxAttempts: options.maxAttempts ?? 3, delayMs: () => 1 },
    claimLeaseMs: 1_000,
    ...(options.onFailureStateChange === undefined ? {} : { onFailureStateChange: options.onFailureStateChange }),
  });
  const coordinator = new SourceDeletionCommandCoordinator({
    transact: <T>(operation: () => T) => database.transaction(operation),
    dataLifecycle,
    cognition: {
      cognitionHeadIdentity: () => ({
        watermark: 0,
        currentHeadDigest: '0'.repeat(64),
        activeHeadCount: 0,
      }),
      exclusiveSourceDeletionSnapshot: () =>
        Promise.resolve({
          watermark: 0,
          overflow: false,
          currentHeadDigest: '0'.repeat(64),
          deleteCount: 0,
          degradeCount: 0,
          keepCount: 0,
          items: [],
        }),
      retractExclusiveSourceCognitions: () => undefined,
    },
    sourceEvidence,
    activitySupport: {
      transaction: <T>(operation: () => T) => database.transaction(operation),
      activityLog: new ActivityLog(database),
      needsAttention: new NeedsAttention(database),
    },
  });
  return {
    database,
    dataLifecycle,
    dataLifecycleRepository,
    sourceEvidence,
    coordinator,
    cleanupAttempts: () => cleanupAttempts,
  };
}

afterEach(() => {
  productionResourceCleanupPolicy.run('global data lifecycle fixture cleanup failed', [
    ...databases.splice(0).map((database) => () => {
      if (database.isOpen) database.close();
    }),
    ...directories.splice(0).map((directory) => () => rmSync(directory, { recursive: true, force: true })),
  ]);
});

describe('global DataLifecycle owner', () => {
  it('separates the current overview from stable bounded revoked-grant history', () => {
    const { dataLifecycle, dataLifecycleRepository } = harness();
    dataLifecycleRepository.insertGrant({
      permissionId: 'active-grant',
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId: 'user-1',
      scope: dataUseScopeAllAny(),
      state: 'granted',
      generation: 1,
      retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
      createdAtMs: 1,
      updatedAtMs: 1,
    });
    for (let index = 0; index < 250; index += 1) {
      dataLifecycleRepository.insertGrant({
        permissionId: `revoked-${String(index).padStart(3, '0')}`,
        useKind: 'NEW_CONVERSATION_CAPTURE',
        userId: 'user-1',
        scope: dataUseScopeAllAny(),
        state: 'revoked',
        generation: index + 2,
        retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
        createdAtMs: index + 2,
        updatedAtMs: Math.floor(index / 3) + 2,
      });
    }

    expect(dataLifecycle.listUseOverviews().find(({ useKind }) => useKind === 'NEW_CONVERSATION_CAPTURE')?.grants).toEqual([
      expect.objectContaining({ permissionId: 'active-grant', state: 'granted' }),
    ]);
    const observed: string[] = [];
    let after = null;
    do {
      const page = dataLifecycle.listGrantHistoryPage({ userId: 'user-1', after, limit: 37 });
      expect(page.grants.length).toBeLessThanOrEqual(37);
      observed.push(...page.grants.map(({ permissionId }) => permissionId));
      after = page.nextCursor;
    } while (after !== null);
    expect(observed).toHaveLength(250);
    expect(new Set(observed).size).toBe(250);
    expect(observed[0]).toBe('revoked-249');
    expect(observed.at(-1)).toBe('revoked-000');
  });

  it.each(['USER_COMMAND_CAPTURE', 'CAPABILITY_EXECUTION'] as const)(
    'rechecks the selected %s grant without substituting another permission across revocation and reopen',
    (useKind) => {
      const { database, dataLifecycle } = harness();
      const scope = exactDataUseScope({ source: 'selected-source', operation: 'selected-operation' });
      const request = { useKind, userId: 'user-1', scope };
      const selected = dataLifecycle.grantUse(request);
      const other = dataLifecycle.grantUse({
        ...request,
        scope: exactDataUseScope({ source: 'other-source', operation: 'other-operation' }),
      });
      const expected = { eligible: true, generation: other.generation, matchedGrants: [selected] };
      expect(dataLifecycle.checkEligibility(request)).toEqual(expected);
      expect(dataLifecycle.checkGrantEligibility(selected.permissionId, request)).toEqual(expected);
      const denied = { eligible: false, generation: other.generation, matchedGrants: [] };
      expect(dataLifecycle.checkGrantEligibility('missing-permission', request)).toEqual(denied);
      expect(dataLifecycle.checkGrantEligibility(other.permissionId, request)).toEqual(denied);
      expect(dataLifecycle.checkGrantEligibility(selected.permissionId, { ...request, userId: 'other-user' })).toEqual(denied);
      expect(
        dataLifecycle.checkGrantEligibility(selected.permissionId, {
          ...request,
          useKind: useKind === 'USER_COMMAND_CAPTURE' ? 'CAPABILITY_EXECUTION' : 'USER_COMMAND_CAPTURE',
        }),
      ).toEqual({ ...denied, generation: 0 });
      for (const wrongScope of [
        exactDataUseScope({ source: 'other-source', operation: 'selected-operation' }),
        exactDataUseScope({ source: 'selected-source', operation: 'other-operation' }),
        exactDataUseScope({ operation: 'selected-operation' }),
        exactDataUseScope({ source: 'selected-source' }),
      ]) {
        expect(dataLifecycle.checkGrantEligibility(selected.permissionId, { ...request, scope: wrongScope })).toEqual(denied);
      }
      const revoked = dataLifecycle.revokeGrant(selected.permissionId);
      expect(dataLifecycle.checkGrantEligibility(selected.permissionId, request)).toEqual({ ...denied, generation: revoked.generation });
      const replacement = dataLifecycle.grantUse(request);
      expect(replacement.permissionId).not.toBe(selected.permissionId);
      expect(dataLifecycle.checkEligibility(request)).toEqual({ eligible: true, generation: replacement.generation, matchedGrants: [replacement] });
      for (const id of [selected.permissionId, 'missing-permission']) {
        expect(dataLifecycle.checkGrantEligibility(id, request)).toEqual({ ...denied, generation: replacement.generation });
      }
      const path = database.get<{ file: string }>('PRAGMA database_list')!.file;
      database.close();
      const reopened = openDatabase(path, 1_000);
      databases.push(reopened);
      const restored = new DataLifecycle(new SqliteDataLifecycleRepository(reopened, new ReadModelStore(reopened)));
      expect(restored.checkGrantEligibility(selected.permissionId, request)).toEqual({ ...denied, generation: replacement.generation });
      expect(restored.checkGrantEligibility(replacement.permissionId, request)).toEqual({
        eligible: true,
        generation: replacement.generation,
        matchedGrants: [replacement],
      });
      expect(reopened.all('PRAGMA foreign_key_check')).toEqual([]);
    },
  );

  it('matches Project-free grants and revokes them through one permission epoch', () => {
    const { database, dataLifecycle } = harness();
    expect(
      dataLifecycle.listUseOverviews().map(({ useKind, generation, grants }) => ({
        useKind,
        generation,
        grants: grants.length,
      })),
    ).toEqual([
      { useKind: 'NEW_CONVERSATION_CAPTURE', generation: 0, grants: 0 },
      { useKind: 'CONVERSATION_HISTORY_READ', generation: 0, grants: 0 },
      { useKind: 'NEW_FILE_IMPORT', generation: 0, grants: 0 },
      { useKind: 'MODEL_PROCESSING', generation: 0, grants: 0 },
      { useKind: 'CONTEXT_DELIVERY', generation: 0, grants: 0 },
      { useKind: 'DIRECTORY_SYNC', generation: 0, grants: 0 },
      { useKind: 'USER_COMMAND_CAPTURE', generation: 0, grants: 0 },
      { useKind: 'EVOLUTION_ANALYSIS', generation: 0, grants: 0 },
      { useKind: 'EXTERNAL_SEARCH_QUERY', generation: 0, grants: 0 },
      { useKind: 'EXTERNAL_PUBLIC_FETCH', generation: 0, grants: 0 },
      { useKind: 'CAPABILITY_EXECUTION', generation: 0, grants: 0 },
    ]);
    const granted = dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: 'user-1',
      scope: modelScope(),
    });
    expect(granted.scope).toEqual({
      agent: { mode: 'ANY' },
      source: { mode: 'ANY' },
      operation: { mode: 'EXACT', value: 'operation-1' },
      processingLocation: { mode: 'EXACT', value: 'REMOTE' },
      provider: { mode: 'EXACT', value: 'provider-1' },
      profileGeneration: { mode: 'EXACT', value: 2 },
      binding: { mode: 'ANY' },
      modelRole: { mode: 'EXACT', value: 'LLM' },
      modelPurpose: { mode: 'EXACT', value: 'COGNITION_INTERPRETATION' },
      destinationFingerprint: { mode: 'EXACT', value: MODEL_DESTINATION_FINGERPRINT },
    });
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'MODEL_PROCESSING',
        userId: 'user-1',
        scope: modelScope(),
      }),
    ).toMatchObject({
      eligible: true,
      generation: 1,
      matchedGrants: [{ permissionId: granted.permissionId }],
    });

    expect(
      dataLifecycle.grantUse({
        useKind: 'MODEL_PROCESSING',
        userId: 'user-1',
        scope: modelScope(),
      }),
    ).toEqual(granted);
    expect(dataLifecycle.listUseOverviews().find((overview) => overview.useKind === 'MODEL_PROCESSING')?.generation).toBe(1);

    for (const scope of [
      modelScope({ operation: 'other-operation' }),
      modelScope({ provider: 'provider-2' }),
      modelScope({ profileGeneration: 3 }),
      modelScope({ modelRole: 'EMBEDDING' }),
      modelScope({ modelPurpose: 'OTHER_PURPOSE' }),
      modelScope({ destinationFingerprint: `sha256:${'e'.repeat(64)}` }),
    ]) {
      expect(
        dataLifecycle.checkEligibility({
          useKind: 'MODEL_PROCESSING',
          userId: 'user-1',
          scope,
        }),
        JSON.stringify(scope),
      ).toMatchObject({
        eligible: false,
        generation: 1,
        matchedGrants: [],
      });
    }

    expect(dataLifecycle.revokeGrant(granted.permissionId)).toMatchObject({ state: 'revoked', generation: 2 });
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'MODEL_PROCESSING',
        userId: 'user-1',
        scope: modelScope(),
      }),
    ).toMatchObject({ eligible: false, generation: 2, matchedGrants: [] });
    expect(
      database.get(
        `SELECT operation_kind, data_use_kind, status, permission_generation
       FROM dl_lifecycle_operations`,
      ),
    ).toEqual({
      operation_kind: 'REVOKE_DATA_USE',
      data_use_kind: 'MODEL_PROCESSING',
      status: 'COMPLETED',
      permission_generation: 2,
    });
  });

  it('requires an exact receiving Agent for CONTEXT_DELIVERY and never covers one from a wildcard Agent grant', () => {
    const { database, dataLifecycle } = harness();
    expect(() =>
      dataLifecycle.grantUse({
        useKind: 'CONTEXT_DELIVERY',
        userId: 'user-1',
      }),
    ).toThrow();
    expect(() =>
      dataLifecycle.grantUse({
        useKind: 'CONTEXT_DELIVERY',
        userId: 'user-1',
        scope: dataUseScopeAllAny(),
      }),
    ).toThrow();
    database.run(
      `UPDATE dl_data_use_generations SET current_generation = 1, updated_at_ms = 1
       WHERE use_kind = 'CONTEXT_DELIVERY'`,
    );
    // A wildcard-Agent CONTEXT_DELIVERY grant can only exist by bypassing the command contract.
    database.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, scope_json, state, generation,
         retention_policy, created_at_ms, updated_at_ms
       ) VALUES (?, 'CONTEXT_DELIVERY', 'user-1', ?, 'granted', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1)`,
      'legacy-wide-context',
      canonicalDataUseScopeJson(dataUseScopeAllAny()),
    );
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'CONTEXT_DELIVERY',
        userId: 'user-1',
        scope: exactDataUseScope({ agent: 'agent-1' }),
      }),
    ).toMatchObject({ eligible: false, matchedGrants: [] });
    const exact = dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: 'user-1',
      scope: exactDataUseScope({ agent: 'agent-1' }),
    });
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'CONTEXT_DELIVERY',
        userId: 'user-1',
        scope: exactDataUseScope({ agent: 'agent-1' }),
      }),
    ).toMatchObject({ eligible: true, matchedGrants: [{ permissionId: exact.permissionId }] });
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'CONTEXT_DELIVERY',
        userId: 'user-1',
        scope: exactDataUseScope({ agent: 'agent-2' }),
      }),
    ).toMatchObject({ eligible: false, matchedGrants: [] });
  });

  it('requires exact Source and operation dimensions for USER_COMMAND_CAPTURE', () => {
    const { dataLifecycle } = harness();
    expect(() =>
      dataLifecycle.grantUse({
        useKind: 'USER_COMMAND_CAPTURE',
        userId: 'user-1',
        scope: dataUseScopeAllAny(),
      }),
    ).toThrow();
    expect(() =>
      dataLifecycle.grantUse({
        useKind: 'USER_COMMAND_CAPTURE',
        userId: 'user-1',
        scope: exactDataUseScope({ source: 'source-1' }),
      }),
    ).toThrow();
    const exact = dataLifecycle.grantUse({
      useKind: 'USER_COMMAND_CAPTURE',
      userId: 'user-1',
      scope: exactDataUseScope({ source: 'source-1', operation: 'command-1' }),
    });
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'USER_COMMAND_CAPTURE',
        userId: 'user-1',
        scope: exactDataUseScope({ source: 'source-1', operation: 'command-1' }),
      }),
    ).toMatchObject({ eligible: true, matchedGrants: [{ permissionId: exact.permissionId }] });
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'USER_COMMAND_CAPTURE',
        userId: 'user-1',
        scope: exactDataUseScope({ source: 'source-1', operation: 'command-2' }),
      }),
    ).toMatchObject({ eligible: false, matchedGrants: [] });
  });

  it('keeps external search and public fetch as non-interchangeable exact grants', () => {
    const { dataLifecycle } = harness();
    const search = exactDataUseScope({
      operation: 'EXTERNAL_EVIDENCE_SEARCH',
      provider: 'TAVILY_SEARCH_V1',
      profileGeneration: 1,
      binding: 'PUBLIC_ABSTRACTED_GAP_V1',
      destinationFingerprint: `sha256:${'a'.repeat(64)}`,
    });
    const fetch = exactDataUseScope({ operation: 'EXTERNAL_EVIDENCE_FETCH', binding: 'PUBLIC_HTTPS_SSRF_GUARDED' });
    expect(() => dataLifecycle.grantUse({ useKind: 'EXTERNAL_SEARCH_QUERY', userId: 'user-1', scope: dataUseScopeAllAny() })).toThrow();
    expect(() =>
      dataLifecycle.grantUse({
        useKind: 'EXTERNAL_SEARCH_QUERY',
        userId: 'user-1',
        scope: exactDataUseScope({
          operation: 'EXTERNAL_EVIDENCE_SEARCH',
          provider: 'TAVILY_SEARCH_V1',
          profileGeneration: 1,
          destinationFingerprint: `sha256:${'a'.repeat(64)}`,
        }),
      }),
    ).toThrow();
    expect(() => dataLifecycle.grantUse({ useKind: 'EXTERNAL_PUBLIC_FETCH', userId: 'user-1', scope: dataUseScopeAllAny() })).toThrow();
    const queryGrant = dataLifecycle.grantUse({ useKind: 'EXTERNAL_SEARCH_QUERY', userId: 'user-1', scope: search });
    expect(dataLifecycle.checkEligibility({ useKind: 'EXTERNAL_SEARCH_QUERY', userId: 'user-1', scope: search })).toMatchObject({
      eligible: true,
      matchedGrants: [{ permissionId: queryGrant.permissionId }],
    });
    expect(dataLifecycle.checkEligibility({ useKind: 'EXTERNAL_PUBLIC_FETCH', userId: 'user-1', scope: fetch }).eligible).toBe(false);
    const fetchGrant = dataLifecycle.grantUse({ useKind: 'EXTERNAL_PUBLIC_FETCH', userId: 'user-1', scope: fetch });
    expect(dataLifecycle.checkEligibility({ useKind: 'EXTERNAL_PUBLIC_FETCH', userId: 'user-1', scope: fetch })).toMatchObject({
      eligible: true,
      matchedGrants: [{ permissionId: fetchGrant.permissionId }],
    });
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'EXTERNAL_SEARCH_QUERY',
        userId: 'user-1',
        scope: exactDataUseScope({
          operation: 'EXTERNAL_EVIDENCE_SEARCH',
          provider: 'TAVILY_SEARCH_V1',
          profileGeneration: 2,
          binding: 'PUBLIC_ABSTRACTED_GAP_V1',
          destinationFingerprint: `sha256:${'a'.repeat(64)}`,
        }),
      }).eligible,
    ).toBe(false);
  });

  it('makes the null-wildcard scope inexpressible and keeps ANY a named choice', () => {
    const allAny = dataUseScopeAllAny();
    expect(DataUseScopeSchema.safeParse(allAny).success).toBe(true);
    expect(parseDataUseScopeJson(canonicalDataUseScopeJson(allAny))).toEqual(allAny);
    // No dimension accepts null, an omitted mode, an unknown mode, or a legacy flat key.
    expect(DataUseScopeSchema.safeParse({ ...allAny, agent: null }).success).toBe(false);
    expect(DataUseScopeSchema.safeParse({ ...allAny, agent: undefined }).success).toBe(false);
    expect(DataUseScopeSchema.safeParse({ ...allAny, agent: {} }).success).toBe(false);
    expect(DataUseScopeSchema.safeParse({ ...allAny, agent: { mode: 'WILDCARD' } }).success).toBe(false);
    expect(DataUseScopeSchema.safeParse({ ...allAny, agent: { mode: 'EXACT' } }).success).toBe(false);
    expect(DataUseScopeSchema.safeParse({ ...allAny, agent: { mode: 'ANY', value: 'agent-1' } }).success).toBe(false);
    expect(DataUseScopeSchema.safeParse({ ...allAny, agent: { mode: 'EXACT', value: '', extra: true } }).success).toBe(false);
    expect(DataUseScopeSchema.parse(exactDataUseScope({ agent: 'agent-1' }))).toEqual(exactDataUseScope({ agent: 'agent-1' }));
    expect(DataUseScopeSchema.safeParse({ ...allAny, agentRegistrationId: null }).success).toBe(false);
    expect(DataUseScopeSchema.safeParse({ agent: 'agent-1' }).success).toBe(false);
    // EXACT values keep their per-dimension validation.
    expect(
      DataUseScopeSchema.safeParse({
        ...allAny,
        profileGeneration: { mode: 'EXACT', value: 0 },
      }).success,
    ).toBe(false);
    expect(
      DataUseScopeSchema.safeParse({
        ...allAny,
        processingLocation: { mode: 'EXACT', value: 'ELSEWHERE' },
      }).success,
    ).toBe(false);
    // The command contract rejects a context delivery grant without an EXACT Agent.
    expect(
      GrantDataUseCommandSchema.safeParse({
        useKind: 'CONTEXT_DELIVERY',
        userId: 'user-1',
      }).success,
    ).toBe(false);
    expect(
      GrantDataUseCommandSchema.safeParse({
        useKind: 'CONTEXT_DELIVERY',
        userId: 'user-1',
        scope: exactDataUseScope({ agent: 'agent-1' }),
      }).success,
    ).toBe(true);
    // Canonical JSON has one fixed key order independent of construction order.
    expect(canonicalDataUseScopeJson(exactDataUseScope({ provider: 'p', agent: 'a' }))).toBe(
      '{"agent":{"mode":"EXACT","value":"a"},"source":{"mode":"ANY"},"operation":{"mode":"ANY"},' +
        '"processingLocation":{"mode":"ANY"},"provider":{"mode":"EXACT","value":"p"},' +
        '"profileGeneration":{"mode":"ANY"},"binding":{"mode":"ANY"},' +
        '"modelRole":{"mode":"ANY"},"modelPurpose":{"mode":"ANY"},' +
        '"destinationFingerprint":{"mode":"ANY"}}',
    );
  });

  it('migrates legacy nullable grant rows into scope_json with identical coverage semantics', () => {
    const v7Directory = mkdtempSync(join(tmpdir(), 'sapilume-global-lifecycle-v7-'));
    directories.push(v7Directory);
    for (const name of readdirSync(defaultMigrationsDir).filter((entry) => entry.slice(0, 4) <= '0007')) {
      copyFileSync(join(defaultMigrationsDir, name), join(v7Directory, name));
    }
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-lifecycle-migrate-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    expect(runMigrations(database, v7Directory)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const legacyInsert = `
      INSERT INTO dl_data_use_grants (
        permission_id, use_kind, user_id, agent_registration_id, source_id, operation_id,
        processing_location, provider_id, profile_generation, state, generation,
        retention_policy, created_at_ms, updated_at_ms
      ) VALUES (?, ?, 'user-1', ?, ?, ?, ?, ?, ?, ?, ?, 'KEEP_UNTIL_USER_DELETES', 1, 1)`;
    database.run(legacyInsert, 'legacy-model', 'MODEL_PROCESSING', null, null, null, 'REMOTE', 'provider-1', 2, 'granted', 1);
    database.run(legacyInsert, 'legacy-capture', 'NEW_CONVERSATION_CAPTURE', 'agent-1', null, null, null, null, null, 'granted', 1);
    database.run(legacyInsert, 'legacy-wide-context', 'CONTEXT_DELIVERY', null, null, null, null, null, null, 'granted', 1);
    database.run(legacyInsert, 'legacy-revoked', 'MODEL_PROCESSING', null, null, null, 'REMOTE', 'provider-1', 2, 'revoked', 2);

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46,
      47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(database.all<{ name: string }>(`SELECT name FROM pragma_table_info('dl_data_use_grants')`).map((column) => column.name)).toEqual([
      'permission_id',
      'use_kind',
      'user_id',
      'scope_json',
      'state',
      'generation',
      'retention_policy',
      'created_at_ms',
      'updated_at_ms',
    ]);
    expect(database.get<{ sql: string }>(`SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'dl_data_use_grants_matching'`)?.sql).toContain(
      '(use_kind, state, user_id)',
    );

    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database)));
    const exactModelScope = modelScope();
    expect(database.get(`SELECT state, generation FROM dl_data_use_grants WHERE permission_id = 'legacy-model'`)).toEqual({ state: 'revoked', generation: 1 });
    const replacementGrant = dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: 'user-1',
      scope: exactModelScope,
    });
    expect(replacementGrant).toMatchObject({ state: 'granted', generation: 2 });
    expect(replacementGrant.permissionId).not.toBe('legacy-model');
    expect(database.get(`SELECT scope_json FROM dl_data_use_grants WHERE permission_id = 'legacy-capture'`)).toEqual({
      scope_json: canonicalDataUseScopeJson(exactDataUseScope({ agent: 'agent-1' })),
    });

    const eligibility = (useKind: 'MODEL_PROCESSING' | 'NEW_CONVERSATION_CAPTURE' | 'CONTEXT_DELIVERY', scope: ReturnType<typeof exactDataUseScope>) =>
      dataLifecycle.checkEligibility({ useKind, userId: 'user-1', scope });
    expect(eligibility('MODEL_PROCESSING', exactModelScope)).toMatchObject({
      eligible: true,
      matchedGrants: [{ permissionId: replacementGrant.permissionId }],
    });
    expect(
      eligibility(
        'MODEL_PROCESSING',
        exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: 'provider-2',
          profileGeneration: 2,
          modelRole: 'LLM',
          modelPurpose: 'COGNITION_INTERPRETATION',
          destinationFingerprint: MODEL_DESTINATION_FINGERPRINT,
        }),
      ),
    ).toMatchObject({ eligible: false, matchedGrants: [] });
    expect(eligibility('NEW_CONVERSATION_CAPTURE', exactDataUseScope({ agent: 'agent-1' }))).toMatchObject({
      eligible: true,
      matchedGrants: [{ permissionId: 'legacy-capture' }],
    });
    expect(eligibility('NEW_CONVERSATION_CAPTURE', exactDataUseScope({ agent: 'agent-2' }))).toMatchObject({
      eligible: false,
      matchedGrants: [],
    });
    // The migrated wildcard-Agent row must not authorize any context delivery.
    expect(eligibility('CONTEXT_DELIVERY', exactDataUseScope({ agent: 'agent-1' }))).toMatchObject({
      eligible: false,
      matchedGrants: [],
    });

    // 0011 seeds the fifth use kind and backfills every pre-0011 row with the
    // binding dimension as an explicit ANY (byte-identical to the canonical
    // seven-dimension form, proven by the scope_json equality above).
    expect(database.get(`SELECT current_generation FROM dl_data_use_generations WHERE use_kind = 'DIRECTORY_SYNC'`)).toEqual({ current_generation: 0 });
    expect(
      database.all<{ mode: string }>(
        `SELECT json_extract(scope_json, '$.binding.mode') AS mode FROM dl_data_use_grants
       ORDER BY permission_id`,
      ),
    ).toEqual(Array.from({ length: 5 }, () => ({ mode: 'ANY' })));
    // The backfilled ANY binding dimension keeps covering every binding scope.
    const boundGrant = dataLifecycle.grantUse({
      useKind: 'DIRECTORY_SYNC',
      userId: 'user-1',
      scope: exactDataUseScope({ binding: 'binding-1' }),
    });
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'DIRECTORY_SYNC',
        userId: 'user-1',
        scope: exactDataUseScope({ binding: 'binding-1' }),
      }),
    ).toMatchObject({ eligible: true, matchedGrants: [{ permissionId: boundGrant.permissionId }] });
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'DIRECTORY_SYNC',
        userId: 'user-1',
        scope: exactDataUseScope({ binding: 'binding-2' }),
      }),
    ).toMatchObject({ eligible: false, matchedGrants: [] });
  });

  it('atomically makes Source content unreadable and keeps Cognition untouched', async () => {
    const { database, sourceEvidence, coordinator } = harness();
    const text = 'durable source';
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'import-1',
      fileOriginId: 'origin-1',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'source.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from(text),
      target: null,
      receivedAtMs: 1,
    });
    database.run(
      `INSERT INTO cg_cognitions (
         cognition_id, current_revision_id, lifecycle_state, created_at_ms
       ) VALUES ('cognition-1', NULL, 'ACTIVE', 1)`,
    );
    database.exec(`
      CREATE TRIGGER reject_cognition_update BEFORE UPDATE ON cg_cognitions
      BEGIN SELECT RAISE(ABORT, 'default deletion wrote Cognition'); END;
      CREATE TRIGGER reject_cognition_delete BEFORE DELETE ON cg_cognitions
      BEGIN SELECT RAISE(ABORT, 'default deletion wrote Cognition'); END;
    `);

    const result = coordinator.request({
      sourceId: imported.sourceId,
      expectedSourceGeneration: 1,
    });

    expect(result).toMatchObject({ completed: true, status: 'completed', sourceGeneration: 2 });
    expect(sourceEvidence.inspectSource(imported.sourceId)).toMatchObject({
      source: { lifecycleState: 'CONTENT_REMOVED', sourceGeneration: 2 },
    });
    expect(database.get(`SELECT cognition_id, lifecycle_state FROM cg_cognitions`)).toEqual({
      cognition_id: 'cognition-1',
      lifecycle_state: 'ACTIVE',
    });
    expect(database.get(`SELECT target_key, generation, source_generation FROM dl_deletion_tombstones`)).toEqual({
      target_key: imported.sourceId,
      generation: 1,
      source_generation: 2,
    });
  });

  it('rolls Source unreadability back when the deletion barrier cannot commit', async () => {
    const { database, sourceEvidence, coordinator } = harness();
    const text = 'rollback source';
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'import-rollback',
      fileOriginId: 'origin-rollback',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'rollback.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from(text),
      target: null,
      receivedAtMs: 1,
    });
    database.exec(`
      CREATE TRIGGER reject_tombstone BEFORE INSERT ON dl_deletion_tombstones
      BEGIN SELECT RAISE(ABORT, 'synthetic tombstone failure'); END;
    `);

    expect(() =>
      coordinator.request({
        sourceId: imported.sourceId,
        expectedSourceGeneration: 1,
      }),
    ).toThrow('synthetic tombstone failure');
    expect(sourceEvidence.inspectSource(imported.sourceId)).toMatchObject({
      source: { lifecycleState: 'ACTIVE', sourceGeneration: 1 },
    });
    expect(database.get<{ count: number }>(`SELECT count(*) AS count FROM dl_deletion_tombstones`)?.count).toBe(0);
  });

  it('expires then removes abandoned cascade previews through bounded maintenance', async () => {
    const { database, dataLifecycleRepository, sourceEvidence, coordinator } = harness();
    const text = 'abandoned preview';
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'import-preview',
      fileOriginId: 'origin-preview',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'preview.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from(text),
      target: null,
      receivedAtMs: 1,
    });
    const preview = await coordinator.previewCascade({
      requestId: 'abandoned-preview',
      userId: 'user-1',
      sourceId: imported.sourceId,
      expectedSourceGeneration: 1,
    });

    expect(dataLifecycleRepository.maintainSourceDeletionPreviews(preview.expiresAtMs, preview.expiresAtMs - 1, 100)).toBe(0);
    expect(database.get<{ status: string }>(`SELECT status FROM dl_source_deletion_previews WHERE preview_id = ?`, preview.previewId)).toEqual({
      status: 'EXPIRED',
    });
    expect(dataLifecycleRepository.maintainSourceDeletionPreviews(preview.expiresAtMs, preview.expiresAtMs, 100)).toBe(1);
    expect(dataLifecycleRepository.findSourceDeletionPreview(preview.previewId)).toBeNull();
  });

  it('persists large cascade previews in atomic bounded batches', async () => {
    const { database, dataLifecycleRepository, sourceEvidence } = harness();
    const text = 'batched preview source';
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'import-batched-preview',
      fileOriginId: 'origin-batched-preview',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'batched-preview.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from(text),
      target: null,
      receivedAtMs: 1,
    });
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, source_id, source_revision_id,
         observed_deletion_generation, processor_version, priority, created_at_ms
       ) VALUES ('preview-trigger', 'AUTOMATIC_WINDOW', ?, ?, 0, 'test', 1, 1)`,
      imported.sourceId,
      imported.sourceRevisionId,
    );
    database.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms
       ) VALUES ('preview-operation', 'preview-trigger', 'received', 'digest', 1, 1)`,
    );
    database.exec(`
      WITH RECURSIVE sequence(value) AS (
        SELECT 0 UNION ALL SELECT value + 1 FROM sequence WHERE value < 1000
      )
      INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
      SELECT printf('preview-cognition-%04d', value), NULL, 'ACTIVE', 1 FROM sequence;
      WITH RECURSIVE sequence(value) AS (
        SELECT 0 UNION ALL SELECT value + 1 FROM sequence WHERE value < 1000
      )
      INSERT INTO cg_revisions (
        cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
        applicability_json, allowed_influence_json, temporal_validity, uncertainty,
        assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
      )
      SELECT printf('preview-revision-%04d', value), printf('preview-cognition-%04d', value),
             1, 'statement', 'WorldClaim',
             '{"summary":"preview fixture","activities":[],"objects":[],"toolsTechnologies":[],"environments":[],"audiences":[]}',
             '[]', 'STANDING', 0,
             'AUTO_DERIVED', 'preview-operation', 'ACTIVE', 1
      FROM sequence;
      UPDATE cg_cognitions
      SET current_revision_id = replace(cognition_id, 'cognition', 'revision');
    `);
    const items = Array.from({ length: 1_001 }, (_, ordinal) => ({
      ordinal,
      cognitionId: `preview-cognition-${String(ordinal).padStart(4, '0')}`,
      currentRevisionId: `preview-revision-${String(ordinal).padStart(4, '0')}`,
      cognitionType: 'WorldClaim' as const,
      statementExcerpt: 'statement',
      action: 'RETRACT' as const,
      provenanceHealth: 'HEALTHY' as const,
      basisCount: 1,
    }));
    const preview = {
      previewId: 'batched-preview',
      requestId: 'batched-preview-request',
      userId: 'user-1',
      sourceId: imported.sourceId,
      sourceDisplayName: 'preview source',
      sourceGeneration: 1,
      deletionGeneration: 0,
      cognitionWatermark: 1,
      currentHeadDigest: 'a'.repeat(64),
      candidateDigest: 'b'.repeat(64),
      candidateCount: items.length,
      candidateBytes: items.length,
      deleteCount: items.length,
      degradeCount: 0,
      keepCount: 0,
      status: 'ACTIVE' as const,
      createdAtMs: 1,
      expiresAtMs: 2,
      confirmedAtMs: null,
      lifecycleOperationId: null,
    };

    dataLifecycleRepository.insertSourceDeletionPreview(preview, items);
    expect(
      database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM dl_source_deletion_preview_items WHERE preview_id = ?`, preview.previewId)?.count,
    ).toBe(items.length);

    const invalidItems = [...items];
    invalidItems[1_000] = { ...invalidItems[1_000]!, cognitionId: items[0]!.cognitionId };
    expect(() =>
      dataLifecycleRepository.insertSourceDeletionPreview(
        {
          ...preview,
          previewId: 'rolled-back-preview',
          requestId: 'rolled-back-preview-request',
        },
        invalidItems,
      ),
    ).toThrow();
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM dl_source_deletion_previews WHERE preview_id = 'rolled-back-preview'`)?.count).toBe(
      0,
    );
    expect(
      database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM dl_source_deletion_preview_items WHERE preview_id = 'rolled-back-preview'`)?.count,
    ).toBe(0);
  });

  it.each([false, true])('rolls back both claim failure writes when the operation update fails (terminal: %s)', async (terminal) => {
    const { database, sourceEvidence, dataLifecycleRepository: repository } = harness();
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'atomic-failure-import',
      fileOriginId: 'atomic-failure-origin',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'atomic-failure.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from('atomic claim fixture'),
      target: null,
      receivedAtMs: 1,
    });
    repository.createSourceDeletion({
      operationId: 'atomic-failure',
      operationKind: 'DELETE_SOURCE_KEEP_COGNITION',
      sourceId: imported.sourceId,
      sourceGeneration: 1,
      deletionGeneration: 1,
      participantNames: ['source'],
      nowMs: 1,
    });
    const claim = repository.claimDue(1, 1, 1_000)[0]!;
    expect(claim).toBeDefined();
    const participantBefore = database.get('SELECT * FROM dl_lifecycle_participant_results WHERE operation_id = ?', claim.operationId);
    const operationBefore = database.get('SELECT * FROM dl_lifecycle_operations WHERE operation_id = ?', claim.operationId);
    database.exec(`CREATE TEMP TRIGGER reject_operation_failure BEFORE UPDATE ON dl_lifecycle_operations
      WHEN NEW.operation_id = 'atomic-failure' BEGIN SELECT RAISE(ABORT, 'synthetic second write failure'); END`);
    const input = { errorCode: 'SYNTHETIC_FAILURE', nextRetryAtMs: terminal ? null : 10, terminal, failedAtMs: 2 };
    expect(() => repository.failClaim(claim.claimToken, input)).toThrow('synthetic second write failure');
    expect(database.get('SELECT * FROM dl_lifecycle_participant_results WHERE operation_id = ?', claim.operationId)).toEqual(participantBefore);
    expect(database.get('SELECT * FROM dl_lifecycle_operations WHERE operation_id = ?', claim.operationId)).toEqual(operationBefore);
    database.exec('DROP TRIGGER reject_operation_failure');
    repository.failClaim(claim.claimToken, input);
    expect(database.get('SELECT status, attempts, claim_token FROM dl_lifecycle_participant_results WHERE operation_id = ?', claim.operationId)).toEqual({
      status: terminal ? 'failed' : 'pending',
      attempts: 1,
      claim_token: null,
    });
    expect(database.get('SELECT status FROM dl_lifecycle_operations WHERE operation_id = ?', claim.operationId)).toEqual({
      status: terminal ? 'FAILED' : 'PARTIAL',
    });
    const settled = database.get('SELECT * FROM dl_lifecycle_participant_results WHERE operation_id = ?', claim.operationId);
    repository.failClaim(claim.claimToken, input);
    expect(database.get('SELECT * FROM dl_lifecycle_participant_results WHERE operation_id = ?', claim.operationId)).toEqual(settled);
  });

  it('resumes durable physical Source cleanup after an owner restart', async () => {
    const { database, sourceEvidence, coordinator, cleanupAttempts } = harness({ failFirstSourceCleanup: true });
    const text = 'retryable physical source';
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'import-retry',
      fileOriginId: 'origin-retry',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'retry.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from(text),
      target: null,
      receivedAtMs: 1,
    });
    const first = coordinator.request({
      sourceId: imported.sourceId,
      expectedSourceGeneration: 1,
    });
    expect(first).toMatchObject({ completed: false, status: 'pending' });
    expect(cleanupAttempts()).toBe(1);
    expect(database.get<{ payload: Buffer }>('SELECT payload FROM se_content_objects WHERE payload IS NOT NULL')?.payload.toString('utf8')).toBe(text);
    const pendingDetail = sourceEvidence.inspectSource(imported.sourceId)!;
    expect(pendingDetail.source.lifecycleState).toBe('DELETE_PENDING');
    expect(pendingDetail.spans).toHaveLength(1);
    expect(pendingDetail.spans.every((span) => span.quote === '' && !span.eligibleForCognition && !span.eligibleForContext)).toBe(true);
    for (const bundle of [
      sourceEvidence.read({
        mode: 'EXACT_SPANS',
        purpose: 'USER_INSPECTION',
        evidenceSpanIds: [imported.evidenceSpanId],
      }),
      sourceEvidence.read({
        mode: 'AROUND_REVISION',
        purpose: 'LOCAL_CONTEXT',
        sourceRevisionId: imported.sourceRevisionId,
        window: 0,
      }),
      sourceEvidence.read({
        mode: 'AFTER_COVERAGE',
        purpose: 'AUTOMATIC_COVERAGE',
        sourceId: imported.sourceId,
        afterRevisionSeq: 0,
        limit: 10,
      }),
    ]) {
      expect(bundle.spans).toHaveLength(1);
      expect(bundle.spans[0]).toMatchObject({ quote: '', eligibleForCognition: false, eligibleForContext: false });
    }
    expect(sourceEvidence.readFileDistillationWindow(imported.sourceRevisionId)).toBeNull();
    expect(sourceEvidence.ensureParagraphSpans(imported.sourceRevisionId)).toEqual([]);
    expect(
      sourceEvidence.exportEvidenceSpans({
        refs: [{ evidenceSpanId: imported.evidenceSpanId, sourceRevisionId: imported.sourceRevisionId }],
      }),
    ).toEqual({ spans: [], omittedCount: 1 });

    const restartedLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database)));
    const restartedSourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, new ReadModelStore(database)), restartedLifecycle);
    restartedLifecycle.attachSourceDeletion({
      participants: [restartedSourceEvidence],
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 1_000,
    });
    const [claim] = restartedLifecycle.claimDue(Number.MAX_SAFE_INTEGER, 1);
    expect(claim).toBeDefined();
    await restartedLifecycle.executeClaim(claim!, new AbortController().signal);
    expect(restartedLifecycle.sourceDeletionOperationView(first.operationId)).toMatchObject({
      completed: true,
      status: 'completed',
    });
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_content_objects WHERE payload IS NOT NULL`)?.count).toBe(0);
    expect(restartedSourceEvidence.inspectSource(imported.sourceId)?.spans).toEqual(pendingDetail.spans);
  });

  it('continues an incomplete Source cleanup quantum without consuming a failure retry', async () => {
    const { database, sourceEvidence, coordinator, dataLifecycle, cleanupAttempts } = harness({ partialFirstSourceCleanup: true });
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'import-partial-cleanup',
      fileOriginId: 'origin-partial-cleanup',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'partial-cleanup.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from('bounded cleanup'),
      target: null,
      receivedAtMs: 1,
    });
    const first = coordinator.request({ sourceId: imported.sourceId, expectedSourceGeneration: 1 });
    expect(first).toMatchObject({ completed: false, status: 'pending' });
    expect(cleanupAttempts()).toBe(1);
    expect(
      database.get<{ attempts: number }>('SELECT attempts FROM dl_lifecycle_participant_results WHERE operation_id = ?', first.operationId)?.attempts,
    ).toBe(0);
    expect(database.get<{ payload: Buffer }>('SELECT payload FROM se_content_objects WHERE payload IS NOT NULL')?.payload).toBeDefined();
    const [claim] = dataLifecycle.claimDue(Number.MAX_SAFE_INTEGER, 1);
    expect(claim).toBeDefined();
    await dataLifecycle.executeClaim(claim!, new AbortController().signal);
    expect(cleanupAttempts()).toBe(2);
    expect(dataLifecycle.sourceDeletionOperationView(first.operationId)).toMatchObject({ completed: true, status: 'completed' });
  });

  it('reports terminal deletion failure and its explicit retry resolution', async () => {
    let failureStateChanges = 0;
    const { sourceEvidence, coordinator, dataLifecycle } = harness({
      failFirstSourceCleanup: true,
      maxAttempts: 1,
      onFailureStateChange: () => {
        failureStateChanges += 1;
      },
    });
    const text = 'terminal then repaired source cleanup';
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'import-terminal-retry',
      fileOriginId: 'origin-terminal-retry',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'terminal-retry.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from(text),
      target: null,
      receivedAtMs: 1,
    });

    const failed = coordinator.request({
      sourceId: imported.sourceId,
      expectedSourceGeneration: 1,
    });
    expect(failed).toMatchObject({ status: 'failed', completed: false });
    expect(failureStateChanges).toBe(1);

    const completed = dataLifecycle.retryFailedSourceDeletion({
      operationId: failed.operationId,
      expectedDeletionGeneration: failed.deletionGeneration,
    });
    expect(completed).toMatchObject({ status: 'completed', completed: true });
    expect(failureStateChanges).toBe(2);
  });
});
