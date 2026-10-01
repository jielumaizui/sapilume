import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityHttpFixture } from '../../test-support/capability-http-fixture.js';
import { openDatabase } from '../../adapters/sqlite/database.js';
import { defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { MemoryPortableInventoryJournal, MemoryPortableRelationshipIndex } from '../../test-support/portable-archive-test-support.js';
import { restorePortableArchiveToStaging } from '../../composition/portable-staging-restore.js';
import { baselineReadModelPublication } from '../../composition/read-model-publication.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { SqliteSourceEvidencePortableExportRepository } from '../../adapters/sqlite/source-evidence-portable-export-repository.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('roundtrips an actual generated Source and exact derivation metadata through encrypted portable export/restore without authority', async () => {
  const fixture = await startCapabilityHttpFixture(roots, cores);
  const problem = await fixture.create();
  const task = await fixture.accept(problem.problemId);
  await fixture.run();
  const output = fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!.output!;
  const original = [...new SqliteSourceEvidencePortableExportRepository(fixture.core.stack.db).sources()].find(
    (source) => source.sourceId === output.sourceId,
  )!;
  fixture.core.stack.portableArchive.startMaintenance(60_000);
  const nowMs = Date.now();
  const preview = await fixture.core.stack.portableArchive.createPreview({ nowMs, expiresAtMs: nowMs + 60_000 });
  const destinationPath = join(roots[0]!, 'generated-analysis.sappa');
  await fixture.core.stack.portableArchive.export({
    operationId: preview.operationId,
    destinationPath,
    passphrase: 'synthetic portable passphrase',
    nowMs: Date.now(),
  });
  const target = openDatabase(join(roots[0]!, 'staging.sqlite'), 5000);
  runMigrations(target, defaultMigrationsDir);
  try {
    await restorePortableArchiveToStaging({
      database: target,
      readModelPublication: baselineReadModelPublication,
      chunks: [readFileSync(destinationPath)],
      passphrase: 'synthetic portable passphrase',
      inventory: new MemoryPortableInventoryJournal(),
      relationships: new MemoryPortableRelationshipIndex(),
      restoredAtMs: Date.now(),
      targetRestoreEpoch: 1,
      installation: { installationId: randomUUID(), controlCenterPort: 31415, dataGenerationId: randomUUID(), activePairBindingId: randomUUID() },
    });
    expect(target.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 0 });
    expect(target.get('SELECT COUNT(*) AS count FROM dl_data_use_grants')).toEqual({ count: 0 });
    const repository = new SqliteSourceEvidenceRepository(target, new ReadModelStore(target));
    expect(repository.capabilityOutputAvailable(output.sourceId)).toBe(true);
    expect(repository.capabilityOutputInputRefs(output.sourceId)).toEqual(original.capabilityProvenance!.inputRefs);
    const reexported = [...new SqliteSourceEvidencePortableExportRepository(target).sources()].find((source) => source.sourceId === output.sourceId)!;
    expect(reexported.capabilityProvenance).toEqual(original.capabilityProvenance);
    expect(target.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(repository.markSourceDeletePending(problem.goalSourceId!, 1)).toBe(true);
    expect(repository.capabilityOutputAvailable(output.sourceId)).toBe(false);
  } finally {
    target.close();
  }
}, 30_000);
