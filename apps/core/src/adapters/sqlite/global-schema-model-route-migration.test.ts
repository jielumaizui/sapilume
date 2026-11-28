import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalModelDestinationJson,
  createGlobalSchemaTestHarness,
  defaultMigrationsDir,
  freezeModelDestination,
  runMigrations,
} from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

describe('P4-05 model route migration', () => {
  it('keeps the active manual base and retires hidden excess backups through UC cleanup', () => {
    const directory = harness.temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 40)) {
      copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
    }
    const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, directory)).toHaveLength(40);
    const endpoint = 'https://models.example.com/v1/chat/completions';
    const destination = canonicalModelDestinationJson(freezeModelDestination(endpoint)!);
    for (const [id, state, updatedAt, credential] of [
      ['active-a', 'active', 1, null],
      ['old-hidden', 'verified', 2, 'llm-old-hidden-secret'],
      ['backup-b', 'verified', 3, null],
      ['backup-c', 'candidate', 4, null],
    ] as const) {
      database.run(
        `INSERT INTO uc_cognition_model_profiles (
        profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
        credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
        state, generation, created_at_ms, updated_at_ms
      ) VALUES (?, 'LLM', 'OPENAI_COMPATIBLE', ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?)`,
        id,
        endpoint,
        id,
        destination,
        credential,
        credential === null ? null : `sha256:${'a'.repeat(64)}`,
        JSON.stringify({ kind: 'LLM', inputBudgetTokens: 4096, outputBudgetTokens: 1024, timeoutMs: 30000 }),
        state === 'candidate' ? null : `sha256:${'b'.repeat(64)}`,
        state,
        updatedAt,
      );
    }
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(
      database.get(`SELECT origin, manual_base_profile_id, manual_base_generation
      FROM uc_model_role_activation WHERE model_role='LLM'`),
    ).toEqual({
      origin: 'MANUAL',
      manual_base_profile_id: 'active-a',
      manual_base_generation: 1,
    });
    expect(
      database.all(`SELECT profile_id, state FROM uc_cognition_model_profiles
      WHERE model_role='LLM' ORDER BY profile_id`),
    ).toEqual([
      { profile_id: 'active-a', state: 'active' },
      { profile_id: 'backup-b', state: 'verified' },
      { profile_id: 'backup-c', state: 'candidate' },
      { profile_id: 'old-hidden', state: 'retired' },
    ]);
    expect(
      database.get(`SELECT service, account, owner_id, status FROM uc_credential_cleanup_operations
      WHERE owner_id='old-hidden'`),
    ).toEqual({
      service: 'com.sapilume.cognition-model.llm',
      account: 'llm-old-hidden-secret',
      owner_id: 'old-hidden',
      status: 'PENDING',
    });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
