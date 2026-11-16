import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');
const source = (path: string): string => readFileSync(join(repositoryRoot, path), 'utf8');

function productionSources(directory = join(repositoryRoot, 'apps/core/src')): readonly string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return productionSources(path);
    return extname(path) === '.ts' && !/\.(?:test|integration)\.ts$/u.test(path) ? [readFileSync(path, 'utf8')] : [];
  });
}

describe('P2-I Windows publication strategy boundaries', () => {
  it('keeps one canonical Hive SQL owner and limits Windows publication to data-only strategy values', () => {
    const strategy = source('apps/core/src/composition/read-model-publication.ts');
    const runtimePolicy = source('apps/core/src/composition/core-runtime-platform-policy.ts');
    const windowsStrategy = source('apps/core/src/composition/windows-read-model-publication.ts');
    const store = source('apps/core/src/support/read-models/read-model-store.ts');
    const maintenance = source('apps/core/src/support/read-models/read-model-maintenance.ts');
    const stack = source('apps/core/src/composition/read-model-stack.ts');
    const hive = source('apps/core/src/support/read-models/cognition-hive-read-model.ts');
    const production = productionSources().join('\n');

    expect(strategy).not.toMatch(/windows-read-model|process\.platform|createStore|createMaintenance/u);
    expect(strategy).toContain('readonly sourceSelection: SourceLibrarySelection');
    expect(strategy).toContain('readonly hiveCellWrite: HiveCellWriteStrategy');
    expect(strategy).toContain('readonly receiptBatchLimits: ReadModelReceiptBatchLimits');
    expect(strategy).not.toMatch(/hiveCellWriter|HiveCellProjectionWriter/u);
    expect(store).toContain('claimDue(nowMs: number');
    expect(store).toContain('this.advanceAppliedWatermark(space)');
    expect(store).not.toMatch(/Windows|Epoch|Continuation/u);
    expect(maintenance).not.toMatch(/Windows|process\.platform|Continuation|Epoch/u);
    expect(stack).toContain('readModelMaintenance: new ReadModelMaintenance({');
    expect(stack.match(/new ReadModelMaintenance\(/gu)).toHaveLength(1);
    expect(runtimePolicy).toContain('readModelPublication: baselineReadModelPublication');
    expect(runtimePolicy).toContain('readModelPublication: windowsReadModelPublication');
    expect(runtimePolicy).toContain("if (platformKind === 'windows') return windowsCoreRuntimePlatformPolicy;");
    expect(runtimePolicy).toContain("if (platformKind === 'macos' || platformKind === 'darwin') return macOSCoreRuntimePlatformPolicy;");
    expect(runtimePolicy).toContain('return baselineCoreRuntimePlatformPolicy;');
    expect(windowsStrategy).not.toMatch(/baselineReadModelPublication|process\.platform|Store|Maintenance|Epoch|Continuation/u);
    expect(windowsStrategy).toContain("cte: (ids) => ({ sql: `VALUES ${ids.map(() => '(?)').join(', ')}`");
    expect(windowsStrategy).toContain('sources: 192');
    expect(windowsStrategy).toContain('batchSize: 1_500');
    expect(windowsStrategy).toContain("encoding: 'values'");
    expect(windowsStrategy).toContain('hive: 2_000');
    expect(windowsStrategy).not.toMatch(/INSERT INTO|app_cognition_hive_cells|db\.run|runMany/u);
    expect(hive).toContain('baselineHiveCellWriteStrategy');
    expect(hive).toContain('batchSize: 1_000');
    expect(hive).toContain("encoding: 'json'");
    expect(hive).toContain('HIVE_CELL_WRITE_STRATEGY_INVALID');
    expect(hive).toContain('HIVE_VALUES_MAX_BATCH_SIZE');
    expect(hive).toContain('INSERT INTO app_cognition_hive_cells');
    expect(hive).toContain('FROM json_each(?) WHERE 1');
    expect(hive).toContain('this.db.run(');
    expect(production.match(/INSERT INTO app_cognition_hive_cells/gu)).toHaveLength(1);
    expect(production).not.toMatch(/hiveCellWriter|HiveCellProjectionWriter/u);
    expect(production.match(/export class ReadModelStore\b/gu)).toHaveLength(1);
    expect(production.match(/export class ReadModelMaintenance\b/gu)).toHaveLength(1);
    for (const removed of [
      'apps/core/src/support/read-models/windows-read-model-store.ts',
      'apps/core/src/support/read-models/windows-read-model-maintenance.ts',
      'apps/core/src/support/read-models/windows-read-model-projection-epoch-store.ts',
    ]) {
      expect(existsSync(join(repositoryRoot, removed))).toBe(false);
    }
  });

  it('keeps Cognition platform policy out of the shared router and domain owner', () => {
    const router = source('apps/core/src/application/application-command-router.ts');
    const cognition = source('apps/core/src/modules/cognition/cognition.ts');
    const coordinator = source('apps/core/src/modules/cognition/cognition-explicit-coordinator.ts');
    const targetResolution = coordinator.slice(
      coordinator.indexOf('  private async resolveTargetPhase('),
      coordinator.indexOf('  /** target_resolved / retry_pending'),
    );
    const composition = source('apps/core/src/composition/cognition-foreground-publisher-composition.ts');

    expect(router).not.toContain('process.platform');
    expect(router).not.toMatch(/windows(?:Admission|Delivery)Queue/iu);
    expect(router).toContain('foregroundPublisher.admit');
    expect(router).toContain('foregroundPublisher.markNotificationDelivered');
    expect(cognition).not.toContain('submitAndClaimBatch');
    expect(cognition).not.toContain('markNotificationsDeliveredBatch');
    expect(targetResolution).not.toContain('modelResolver');
    expect(composition).toContain('COGNITION_FOREGROUND_BATCH_LIMIT = 64');
    expect(composition).toContain('WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT = 1_024');
    expect(composition).toContain('transaction.transaction(() =>');
    expect(composition).toContain("platform === 'win32'");
    expect(composition).toContain('WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT : Number.POSITIVE_INFINITY');
    expect(composition).not.toContain('SerialCognitionForegroundPublisher');
  });

  it('keeps Source exact-quote slicing and claim release in the Windows adapter', () => {
    const contract = source('apps/core/src/modules/source-evidence/source-evidence-persistence-contract.ts');
    const sharedWork = source('apps/core/src/modules/source-evidence/source-exact-quote-index-work.ts');
    const sharedRepository = source('apps/core/src/adapters/sqlite/source-exact-quote-index-repository.ts');
    const windowsExecution = source('apps/core/src/adapters/sqlite/windows-source-exact-quote-index-execution.ts');
    const windowsRepository = source('apps/core/src/adapters/sqlite/windows-source-exact-quote-index-repository.ts');
    const composition = source('apps/core/src/composition/source-exact-quote-index-composition.ts');

    expect(contract).not.toContain('contentBytes');
    expect(contract).not.toContain('readContentSlice');
    expect(sharedWork).not.toContain('process.platform');
    expect(sharedWork).not.toContain('readContentSlice');
    expect(sharedRepository).not.toContain('process.platform');
    expect(sharedRepository).not.toContain('readContentSlice');
    expect(windowsExecution).toContain('WINDOWS_EXACT_QUOTE_SMALL_BATCH_RECEIPTS = 448');
    expect(windowsExecution).toContain('appendChunkAndRelease');
    expect(windowsRepository).toContain('readContentSlice');
    expect(windowsRepository).toContain('releaseChunkProgress');
    expect(sharedRepository).not.toContain('releasePending');
    expect(composition).toContain("platform === 'win32'");
    expect(composition).toContain('BaselineSourceExactQuoteIndexExecution');
  });

  it('keeps evidence-span SQL and batching behind one injected writer strategy', () => {
    const repository = source('apps/core/src/adapters/sqlite/source-evidence-repository.ts');
    const baselineWriter = source('apps/core/src/adapters/sqlite/source-evidence-span-writer.ts');
    const windowsWriter = source('apps/core/src/adapters/sqlite/windows-source-evidence-span-writer.ts');
    const composition = source('apps/core/src/composition/source-evidence-span-writer-composition.ts');
    const persistence = source('apps/core/src/composition/source-evidence-persistence-composition.ts');

    expect(repository).not.toContain('process.platform');
    expect(repository).not.toContain('json_each(?)');
    expect(repository).toContain('this.evidenceSpanWriter.insert(batch)');
    expect(baselineWriter).toContain('BASELINE_EVIDENCE_SPAN_INSERT_BATCH_SIZE = 1_000');
    expect(baselineWriter).toContain('FROM json_each(?)');
    expect(windowsWriter).toContain('WINDOWS_EVIDENCE_SPAN_INSERT_BATCH_SIZE = 1_000');
    expect(windowsWriter).toContain('VALUES ${Array.from');
    expect(composition).toContain("platform === 'win32'");
    expect(persistence).toContain('createSourceEvidenceSpanWriter(database, platform)');
  });
});
