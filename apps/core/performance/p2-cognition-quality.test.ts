import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteCognitionQualityStore } from '../src/adapters/sqlite/cognition-quality-store.js';
import { CognitionOrganizationStore } from '../src/adapters/sqlite/cognition-organization-store.js';
import { openDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { CognitionQuality } from '../src/modules/cognition/cognition-quality.js';
import { NeedsAttention } from '../src/support/needs-attention.js';
import { CognitionHiveReadModel } from '../src/support/read-models/cognition-hive-read-model.js';
import { CognitionMocReadModel } from '../src/support/read-models/cognition-moc-read-model.js';
import { CognitionWorkshopReadModel } from '../src/support/read-models/cognition-workshop-read-model.js';
import { GardenSummaryReadModel } from '../src/support/read-models/garden-summary-read-model.js';
import { ReadModelMaintenance } from '../src/support/read-models/read-model-maintenance.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { SourceLibraryReadModel } from '../src/support/read-models/source-library-read-model.js';
import { buildCanonicalHiveCorpus } from './hive-performance-fixture.js';
import { percentile } from './read-model-performance-harness.js';
import { startIsolatedCore } from './read-model-performance-harness.js';

const COGNITIONS = 10_000;
const QUALITY_AND_PROJECTION_BUDGET_MS = 8_000;
const ATTENTION_PAGE_P99_BUDGET_MS = 40;
const HIVE_STARTUP_COGNITIONS = 10_000;
const HIVE_STARTUP_BUDGET_MS = 5_000;
const HIVE_STARTUP_LAG_P99_BUDGET_MS = 50;
const MOC_NODES = 10_000;
const MOC_PROJECTION_BUDGET_MS = 3_000;
const MOC_PAGE_P95_BUDGET_MS = 25;
const MOC_PAGE_P99_BUDGET_MS = 40;
const MOC_PAGE_RESPONSE_BUDGET_BYTES = 64 * 1024;
const MOC_PAGE_RSS_BUDGET_BYTES = 32 * 1024 * 1024;
const directory = mkdtempSync(join(tmpdir(), 'sapilume-quality-performance-'));
const database = openDatabase(join(directory, 'sapilume.db'), 5_000);

beforeAll(() => {
  runMigrations(database, defaultMigrationsDir);
  database.run("INSERT INTO uc_users VALUES ('quality-user','en','done',1,1)");
  database.run(
    `INSERT INTO se_sources
    (source_id,user_id,source_kind,stable_origin_key,source_generation,lifecycle_state,created_at_ms)
    VALUES ('quality-source','quality-user','FILE',?,1,'ACTIVE',1)`,
    Buffer.from('quality-source'),
  );
  database.run(
    `INSERT INTO se_content_objects
    (content_id,sha256,byte_length,payload,created_at_ms)
    VALUES ('quality-content',?,4,?,1)`,
    'a'.repeat(64),
    Buffer.from('test'),
  );
  database.run(`INSERT INTO se_source_revisions
    (source_revision_id,source_id,revision_seq,revision_kind,completeness,content_id,
     permission_generation_observed,deletion_generation_observed,committed_at_ms)
    VALUES ('quality-source-r1','quality-source',1,'FILE_IMPORTED','COMPLETE',
            'quality-content',0,0,1)`);
  database.run(`INSERT INTO se_evidence
    (evidence_id,source_revision_id,role,fragment_ordinal,created_at_ms)
    VALUES ('quality-evidence','quality-source-r1','DOCUMENT',0,1)`);
  database.run(
    `INSERT INTO se_evidence_spans
    (evidence_span_id,evidence_id,start_utf8_byte,end_utf8_byte,quote_sha256,created_at_ms)
    VALUES ('quality-span','quality-evidence',0,4,?,1)`,
    'a'.repeat(64),
  );
  database.run(`INSERT INTO cg_triggers
    (trigger_id,kind,observed_deletion_generation,processor_version,priority,created_at_ms)
    VALUES ('quality-trigger','AUTOMATIC_WINDOW',0,'quality-performance-v1',1,1)`);
  database.run(`INSERT INTO cg_operations
    (operation_id,trigger_id,state,input_digest,created_at_ms,updated_at_ms,terminal_at_ms)
    VALUES ('quality-operation','quality-trigger','completed','quality-performance',1,1,1)`);
  const cognitionRows: Array<readonly [string]> = [];
  const revisionRows: Array<readonly [string, string, string, number]> = [];
  const headRows: Array<readonly [string, string]> = [];
  const evidenceRows: Array<readonly [string]> = [];
  for (let index = 0; index < COGNITIONS; index += 1) {
    const id = String(index).padStart(5, '0');
    cognitionRows.push([`quality-cognition-${id}`]);
    revisionRows.push([`quality-revision-${id}`, `quality-cognition-${id}`, `quality statement ${id}`, 60_000 + index]);
    headRows.push([`quality-revision-${id}`, `quality-cognition-${id}`]);
    evidenceRows.push([`quality-revision-${id}`]);
  }
  database.transaction(() => {
    database.runMany(
      `INSERT INTO cg_cognitions
       (cognition_id,current_revision_id,lifecycle_state,created_at_ms)
       VALUES (?,NULL,'ACTIVE',1)`,
      cognitionRows,
    );
    database.runMany(
      `INSERT INTO cg_revisions (
         cognitive_revision_id,cognition_id,revision_no,statement,cognition_type,
         applicability_json,allowed_influence_json,temporal_validity,expires_at_ms,
         uncertainty,assertion_status,created_by_operation_id,lifecycle_state,created_at_ms
       ) VALUES (?,?,1,?,'WorldClaim','{}','["RETRIEVAL"]','EFFECTIVE_WINDOW',?,
                 0.1,'AUTO_DERIVED','quality-operation','ACTIVE',1)`,
      revisionRows,
    );
    database.runMany('UPDATE cg_cognitions SET current_revision_id=? WHERE cognition_id=?', headRows);
    database.runMany(
      `INSERT INTO cg_revision_evidence
       (cognitive_revision_id,evidence_span_id,source_revision_id,link_role,ordinal)
       VALUES (?,'quality-span','quality-source-r1','BASIS',0)`,
      evidenceRows,
    );
  });
}, 30_000);

afterAll(() => {
  database.close();
  rmSync(directory, { recursive: true, force: true });
});

function maintenanceFor(readModels: ReadModelStore): ReadModelMaintenance {
  return new ReadModelMaintenance({
    store: readModels,
    sources: new SourceLibraryReadModel(database),
    workshop: new CognitionWorkshopReadModel(database),
    hive: new CognitionHiveReadModel(database),
    moc: new CognitionMocReadModel(database),
    garden: new GardenSummaryReadModel(database),
    needsAttention: new NeedsAttention(database),
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 30_000,
  });
}

async function drainReadModels(maintenance: ReadModelMaintenance): Promise<number> {
  const signal = new AbortController().signal;
  let claims = 0;
  for (; claims < 1_000; claims += 1) {
    const claim = maintenance.claimDue(Date.now(), 1)[0];
    if (claim === undefined) return claims;
    await maintenance.executeClaim(claim, signal);
  }
  throw new Error('read-model performance drain exceeded its fixed claim denominator');
}

describe('P2-03D quality and global projection performance', () => {
  it('evaluates and projects a production-shaped corpus through the real owner chain', async () => {
    const readModels = new ReadModelStore(database);
    const quality = new CognitionQuality({
      repository: new SqliteCognitionQualityStore(database, readModels),
      claimLeaseMs: 30_000,
    });
    const maintenance = maintenanceFor(readModels);
    const signal = new AbortController().signal;
    const started = performance.now();
    for (let batch = 0; batch < 128; batch += 1) {
      const claim = quality.claimDue(Date.now(), 1)[0];
      if (claim === undefined) throw new Error('quality performance sweep stopped before completion');
      await quality.executeClaim(claim, signal);
      await drainReadModels(maintenance);
      if (database.get<{ sweep_stage: string }>('SELECT sweep_stage FROM cg_quality_evaluation_state WHERE state_id=1')?.sweep_stage === 'IDLE') break;
    }
    const durationMs = performance.now() - started;

    expect(database.get('SELECT COUNT(*) AS count FROM cg_quality_finding_heads')).toEqual({ count: COGNITIONS });
    expect(database.get('SELECT COUNT(*) AS count FROM app_cognition_workshop_findings')).toEqual({
      count: COGNITIONS,
    });
    expect(database.get("SELECT COUNT(*) AS count FROM app_needs_attention WHERE state='open'")).toEqual({
      count: COGNITIONS,
    });
    expect(database.get('SELECT COUNT(*) AS count FROM app_cognition_hive_cells')).toEqual({ count: COGNITIONS });
    expect(
      database.get(
        `SELECT COUNT(*) AS count FROM app_cognition_hive_cells
       WHERE freshness_status='EXPIRED' AND quality_finding_count=1`,
      ),
    ).toEqual({ count: COGNITIONS });
    expect(durationMs).toBeLessThan(QUALITY_AND_PROJECTION_BUDGET_MS);
    const attention = new NeedsAttention(database);
    const pageSamples = Array.from({ length: 30 }, () => {
      const pageStarted = performance.now();
      const page = attention.pageOpen();
      const elapsed = performance.now() - pageStarted;
      expect(page.issues).toHaveLength(20);
      expect(page.totalCount).toBe(COGNITIONS);
      return elapsed;
    });
    expect(percentile(pageSamples, 0.99)).toBeLessThanOrEqual(ATTENTION_PAGE_P99_BUDGET_MS);
  }, 20_000);

  it('projects and pages a fixed 10k-node MOC corpus through mutation receipts', async () => {
    const readModels = new ReadModelStore(database);
    const organization = new CognitionOrganizationStore(database, readModels);
    database.transaction(() => {
      for (let index = 0; index < MOC_NODES; index += 1) {
        const suffix = String(index).padStart(5, '0');
        organization.insertTopic(
          {
            topicId: `moc-topic-${suffix}`,
            displayName: `MOC topic ${suffix}`,
            state: 'CONFIRMED',
            suggestedByOperationId: null,
            authorizedByUserId: 'quality-user',
            createdAtMs: 10_000 + index,
            updatedAtMs: 10_000 + index,
          },
          `quality-cognition-${String(index % COGNITIONS).padStart(5, '0')}`,
        );
      }
    });
    const projectionStarted = performance.now();
    const projectionClaims = await drainReadModels(maintenanceFor(readModels));
    const projectionMs = performance.now() - projectionStarted;
    expect(database.get('SELECT COUNT(*) AS count FROM app_cognition_moc_nodes')).toEqual({ count: MOC_NODES });
    expect(database.get('SELECT COUNT(*) AS count FROM app_cognition_moc_memberships')).toEqual({ count: MOC_NODES });
    expect(projectionClaims).toBeGreaterThan(1);
    expect(projectionMs).toBeLessThan(MOC_PROJECTION_BUDGET_MS);

    const moc = new CognitionMocReadModel(database);
    for (let warmup = 0; warmup < 3; warmup += 1) moc.nodes({ limit: 100, cursor: null });
    const rssBefore = process.memoryUsage().rss;
    const lag = monitorEventLoopDelay({ resolution: 1 });
    lag.enable();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const samples: number[] = [];
    let responseBytes = 0;
    for (let sample = 0; sample < 30; sample += 1) {
      const started = performance.now();
      const page = moc.nodes({ limit: 100, cursor: null });
      samples.push(performance.now() - started);
      responseBytes = Math.max(responseBytes, Buffer.byteLength(JSON.stringify(page)));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    lag.disable();
    const metrics = {
      runtime: `${process.platform}-${process.arch}-node-${process.version}`,
      corpusNodes: MOC_NODES,
      projectionClaims,
      projectionMs,
      p50: percentile(samples, 0.5),
      p95: percentile(samples, 0.95),
      p99: percentile(samples, 0.99),
      rssDeltaBytes: Math.max(0, process.memoryUsage().rss - rssBefore),
      eventLoopLagP99Ms: lag.percentile(99) / 1_000_000,
      responseBytes,
    };
    console.info(`P2-03D MOC fixed corpus: ${JSON.stringify(metrics)}`);
    expect(metrics.p95).toBeLessThanOrEqual(MOC_PAGE_P95_BUDGET_MS);
    expect(metrics.p99).toBeLessThanOrEqual(MOC_PAGE_P99_BUDGET_MS);
    expect(metrics.rssDeltaBytes).toBeLessThanOrEqual(MOC_PAGE_RSS_BUDGET_BYTES);
    expect(metrics.eventLoopLagP99Ms).toBeLessThanOrEqual(HIVE_STARTUP_LAG_P99_BUDGET_MS);
    expect(metrics.responseBytes).toBeLessThanOrEqual(MOC_PAGE_RESPONSE_BUDGET_BYTES);
  }, 20_000);

  it('does not starve Hive convergence while first-run quality evaluates the same owners', async () => {
    const hiveDataDir = join(directory, 'hive-startup');
    mkdirSync(hiveDataDir);
    await buildCanonicalHiveCorpus(hiveDataDir, HIVE_STARTUP_COGNITIONS, 'none', 'PENDING');
    const core = await startIsolatedCore(hiveDataDir);
    try {
      await core.startLagMeasurement();
      for (;;) {
        const response = await fetch(`${core.origin}/api/v1/cognitions?limit=1`, {
          headers: { origin: core.origin, 'x-sapilume-web-session': core.sessionToken },
        });
        expect(response.status).toBe(200);
        const body = (await response.json()) as { readModel?: { readiness?: string } };
        if (body.readModel?.readiness === 'CURRENT') break;
        expect(body.readModel?.readiness).not.toBe('FAILED');
        const elapsedMs = performance.now() - core.startedAtMs;
        if (elapsedMs > HIVE_STARTUP_BUDGET_MS) {
          throw new Error(`quality evaluation starved the Hive reading surface after ${elapsedMs}ms`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await core.readLagP99Ms()).toBeLessThanOrEqual(HIVE_STARTUP_LAG_P99_BUDGET_MS);
    } finally {
      await core.close();
    }
  }, 30_000);
});
