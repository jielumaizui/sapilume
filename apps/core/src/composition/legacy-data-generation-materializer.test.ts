import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from './paths.js';
import { classifyLegacyInstallationRoot } from './legacy-installation-snapshot.js';
import { bindLegacyDataGeneration, materializeLegacyDataGeneration } from './legacy-data-generation-materializer.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

function legacyMaterializationFixture() {
  const legacyRoot = mkdtempSync(join(tmpdir(), 'sapilume-legacy-data-'));
  roots.push(legacyRoot);
  chmodSync(legacyRoot, 0o700);
  const source = openDatabase(join(legacyRoot, 'sapilume.db'), 5_000);
  const installationId = randomUUID();
  try {
    runMigrations(source, defaultMigrationsDir);
    source.run('UPDATE sl_schema_metadata SET restore_epoch = 5 WHERE metadata_id = 1');
    source.run('INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, 43123, 1)', installationId);
  } finally {
    source.close();
  }
  chmodSync(join(legacyRoot, 'sapilume.db'), 0o600);
  const installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-e-data-'));
  roots.push(installationRoot);
  chmodSync(installationRoot, 0o700);
  return {
    snapshot: classifyLegacyInstallationRoot(legacyRoot)!,
    installationRoot,
    installationId,
    dataGenerationId: randomUUID(),
  };
}

describe('legacy data generation materializer', () => {
  it('backs up and validates before the durable store intent permits DB binding', async () => {
    const { snapshot, installationRoot, installationId, dataGenerationId } = legacyMaterializationFixture();

    const generated = await materializeLegacyDataGeneration({
      generationsRoot: join(installationRoot, 'generations'),
      legacyDatabase: snapshot.database,
      dataGenerationId,
      activePairBindingId: 'binding-1',
      installationId,
      controlCenterPort: 43123,
      migrationsDir: defaultMigrationsDir,
      platform: 'darwin',
    });

    expect(generated.dataDir).toBe(join(installationRoot, 'generations', 'data', dataGenerationId));
    expect(generated.restoreEpoch).toBe(5);
    const resumed = await materializeLegacyDataGeneration({
      generationsRoot: join(installationRoot, 'generations'),
      legacyDatabase: snapshot.database,
      dataGenerationId,
      activePairBindingId: 'binding-1',
      installationId,
      controlCenterPort: 43123,
      migrationsDir: defaultMigrationsDir,
      platform: 'darwin',
    });
    expect(resumed.restoreEpoch).toBe(5);
    let reopened = openDatabase(join(generated.dataDir, 'sapilume.db'), 5_000);
    try {
      expect(reopened.get('SELECT data_generation_id, active_pair_binding_id FROM app_installations')).toEqual({
        data_generation_id: null,
        active_pair_binding_id: null,
      });
    } finally {
      reopened.close();
    }
    bindLegacyDataGeneration({
      dataDir: generated.dataDir,
      dataGenerationId,
      activePairBindingId: 'binding-1',
      installationId,
      controlCenterPort: 43123,
    });
    reopened = openDatabase(join(generated.dataDir, 'sapilume.db'), 5_000);
    try {
      expect(reopened.get('SELECT data_generation_id, active_pair_binding_id FROM app_installations')).toEqual({
        data_generation_id: dataGenerationId,
        active_pair_binding_id: 'binding-1',
      });
    } finally {
      reopened.close();
    }
  });

  it.runIf(process.platform === 'win32')('reclaims only the exact Windows operation staging owner before retrying', async () => {
    const { snapshot, installationRoot, installationId, dataGenerationId } = legacyMaterializationFixture();
    const dataParent = join(installationRoot, 'generations', 'data');
    secureNativeFiles.ensureOwnerOnlyDirectory(dataParent);
    const dataParentIdentity = statSync(dataParent, { bigint: true });
    const stagingLeaf = `staging-${dataGenerationId}`;
    secureNativeFiles.createOwnerOnlyDirectory(dataParent, dataParentIdentity.dev, dataParentIdentity.ino, stagingLeaf);

    const generated = await materializeLegacyDataGeneration({
      generationsRoot: join(installationRoot, 'generations'),
      legacyDatabase: snapshot.database,
      dataGenerationId,
      activePairBindingId: 'binding-1',
      installationId,
      controlCenterPort: 43123,
      migrationsDir: defaultMigrationsDir,
      platform: 'win32',
    });

    expect(generated.dataDir).toBe(join(dataParent, dataGenerationId));
    expect(generated.restoreEpoch).toBe(5);
  });
});
