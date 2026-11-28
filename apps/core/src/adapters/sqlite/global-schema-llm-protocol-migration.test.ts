import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, freezeModelDestination, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteModelProfileRepository } from './model-profile-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

it('upgrades populated profiles without changing identity, activation references or foreign keys', () => {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 51)) {
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  }
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(db, directory)).toHaveLength(51);
  const repository = new SqliteModelProfileRepository(db);
  const endpointUrl = 'https://model.example/v1/chat/completions';
  const profile = {
    profileId: 'preserved-model',
    role: 'LLM' as const,
    adapterKind: 'OPENAI_COMPATIBLE' as const,
    endpointUrl,
    modelId: 'old-model',
    destination: freezeModelDestination(endpointUrl)!,
    credentialRef: 'isolated-ref',
    credentialFingerprint: 'sha256:fixture',
    limits: { kind: 'LLM' as const, inputBudgetTokens: 8192, outputBudgetTokens: 1024, timeoutMs: 30000 },
    capabilityFingerprint: 'sha256:previous-capability',
    state: 'active' as const,
    generation: 7,
    createdAtMs: 1,
    updatedAtMs: 2,
  };
  repository.insertProfile(profile);
  db.run("UPDATE uc_model_role_activation SET manual_base_profile_id = ?, manual_base_generation = 7 WHERE model_role = 'LLM'", profile.profileId);
  db.run('INSERT INTO ct_model_route_inflight VALUES (?, ?, ?, ?)', 'pending-exposure', profile.profileId, 7, 1);
  const before = db.all('SELECT * FROM uc_cognition_model_profiles');
  const triggers = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name");
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
  expect(repository.findProfileById(profile.profileId)).toEqual(profile);
  expect(db.all('SELECT * FROM uc_cognition_model_profiles')).toEqual(before);
  expect(db.all("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")).toEqual(
    [
      ...triggers,
      ...[
        'ct_selection_frame_consumer_matches',
        'se_connector_native_event_immutable',
        'se_connector_turn_capture_immutable',
        'se_connector_turn_capture_insert',
        'se_connector_turn_revision_binding',
        'se_conversation_head_generation_update',
        'se_conversation_head_identity_immutable',
        'se_conversation_head_source_insert',
        'se_conversation_head_source_update',
        'se_source_capture_generation_immutable',
        'ac_experimental_result_owner',
        'ev_capability_bodies_content_immutable',
        'ev_capability_bodies_identity_immutable',
        'ev_training_permits_immutable',
        'ev_learning_root_required',
        'ev_learning_root_immutable',
        'ev_learning_method_ref_immutable',
        'ev_learning_comparison_identity_immutable',
        'ev_learning_outer_protocol_immutable',
        'ev_training_input_immutable',
        'ev_capability_protocol_immutable',
        'ev_capability_case_seen_group',
        'ev_capability_case_identity_immutable',
        'ev_capability_case_consumption_monotonic',
        'ev_capability_case_content_immutable',
        'ev_capability_trial_case_scope',
        'ev_capability_trial_identity_immutable',
        'ev_capability_trial_execution_immutable',
        'ev_capability_trial_method_immutable',
        'ev_capability_trial_settlement_immutable',
      ].map((name) => ({ name })),
    ].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)),
  );
  expect(db.get('SELECT profile_id FROM ct_model_route_inflight')).toEqual({ profile_id: profile.profileId });
  expect(db.get('SELECT manual_base_profile_id FROM uc_model_role_activation')).toEqual({ manual_base_profile_id: profile.profileId });
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  expect(db.get('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
  expect(() => db.run('DELETE FROM uc_cognition_model_profiles WHERE profile_id = ?', profile.profileId)).toThrow();
  expect(() => repository.insertProfile({ ...profile, profileId: 'second-active', adapterKind: 'ANTHROPIC_MESSAGES' })).toThrow();
  repository.insertProfile({ ...profile, profileId: 'messages', adapterKind: 'ANTHROPIC_MESSAGES', state: 'candidate' });
  repository.insertProfile({ ...profile, profileId: 'responses', adapterKind: 'OPENAI_RESPONSES', state: 'candidate' });
  expect(
    repository
      .listProfiles()
      .map((row) => row.adapterKind)
      .sort(),
  ).toEqual(['ANTHROPIC_MESSAGES', 'OPENAI_COMPATIBLE', 'OPENAI_RESPONSES']);
  expect(() => db.run("UPDATE uc_cognition_model_profiles SET model_role='EMBEDDING' WHERE profile_id='messages'")).toThrow();
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([]);
});
