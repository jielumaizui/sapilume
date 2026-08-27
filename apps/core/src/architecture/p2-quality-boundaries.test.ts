import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');
// CI checks out CRLF on Windows; source contracts compare logical lines.
const read = (path: string): string => readFileSync(resolve(repositoryRoot, path), 'utf8').replace(/\r\n/gu, '\n');

function productionSources(): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      if (['dist', 'node_modules'].includes(entry)) continue;
      const path = resolve(directory, entry);
      if (statSync(path).isDirectory()) visit(path);
      else if (['.ts', '.tsx'].includes(extname(path)) && !/\.test\.[^.]+$/u.test(path)) files.push(path);
    }
  };
  visit(resolve(repositoryRoot, 'apps'));
  return files;
}

describe('P2-03E cognition milestone boundaries', () => {
  it('keeps startup and HTTP consumers on the bounded NeedsAttention page owner', () => {
    const support = read('apps/core/src/support/needs-attention.ts');
    const server = read('apps/core/src/adapters/loopback-http/server.ts');
    const userControl = read('apps/core/src/adapters/loopback-http/user-control-routes.ts');
    const routes = read('apps/core/src/adapters/loopback-http/system-routes.ts');
    const readModelStore = read('apps/core/src/support/read-models/read-model-store.ts');
    const hive = read('apps/core/src/support/read-models/cognition-hive-read-model.ts');
    const workshop = read('apps/core/src/support/read-models/cognition-workshop-read-model.ts');
    const moc = read('apps/core/src/support/read-models/cognition-moc-read-model.ts');
    const organizationContract = read('apps/core/src/modules/cognition/cognition-organization-contract.ts');
    const organizationStore = read('apps/core/src/adapters/sqlite/cognition-organization-store.ts');
    const qualityStore = read('apps/core/src/adapters/sqlite/cognition-quality-store.ts');
    const qualityModel = read('apps/core/src/adapters/sqlite/cognition-quality-store-model.ts');
    const migration = read('db/global-migrations/0021_cognition_quality_moc.sql');
    const receiptBinding = read('db/global-migrations/0022_cognition_model_receipt_binding.sql');

    expect(support).toContain('pageOpen(input:');
    expect(support).toContain('LIMIT ?`');
    expect(server).toContain('needsAttention: options.needsAttention.pageOpen()');
    expect(userControl.match(/needsAttention: options\.needsAttention\.pageOpen\(\)/gu)).toHaveLength(2);
    expect(routes).toContain("app.get('/api/v1/needs-attention'");
    expect(readModelStore).toContain("for (const space of ['hive', 'garden'] as const)");
    expect(readModelStore).toContain('INDEXED BY app_projection_work_scheduled');
    expect(readModelStore).not.toMatch(/nextScheduledDueAtMs|observeScheduledDueAt|readNextScheduledDueAtMs|SELECT DISTINCT projection_kind/u);
    expect(readModelStore).toContain("!['garden', 'hive'].includes(input.space)");
    expect(hive).toContain('LEFT JOIN cg_quality_cognition_summary AS quality\n         ON quality.cognition_id = cognition.cognition_id');
    expect(hive).not.toContain('CROSS JOIN cg_quality_finding_versions AS finding');
    expect(hive).toContain('import { cognitionFreshness }');
    expect(hive).toMatch(/freshnessStatus:\s*cognitionFreshness\(\s*\{/u);
    expect(hive).not.toContain('WHEN finding.active_from_ms');
    expect(workshop).toContain("selected.value ->> '$.findingVersion'");
    expect(workshop).toContain('ON CONFLICT(finding_key, finding_version) DO NOTHING');
    expect(workshop).not.toContain('MAX(finding_version)');
    expect(qualityStore).toContain('FROM cg_quality_finding_heads AS head');
    expect(qualityStore).toContain("from '../../support/canonical-json.js'");
    expect(qualityModel).not.toContain('function canonicalJson');
    expect(receiptBinding).toContain('CREATE UNIQUE INDEX cg_model_calls_operation_round');
    expect(receiptBinding).toContain('cg_interpretations_model_receipt_binding_insert');
    expect(migration).toContain('ON app_needs_attention (state, updated_at_ms DESC, issue_id DESC)');
    expect(migration).toContain('CREATE TABLE app_needs_attention_generation');
    expect(migration).toContain("CHECK (status <> 'scheduled' OR projection_kind IN ('HIVE', 'GARDEN'))");
    expect(migration).not.toContain('app_projection_work_hive_cognition_unclaimed');
    expect(migration).not.toContain('app_projection_work_owner_pending');
    expect(migration).toContain('CREATE TABLE cg_quality_finding_heads');
    expect(migration).toContain('CREATE TABLE cg_quality_current_finding_cognitions');
    expect(migration).toContain('current quality membership does not match its immutable finding');
    expect(migration).toContain('quality cognition summary does not match current memberships');
    expect(hive).not.toContain('applyMoc');
    expect(hive).not.toContain('app_cognition_moc_');
    expect(moc).toContain('WHERE node.page_seq > ? AND node.page_seq <= ?');
    expect(moc).toContain('WHERE membership.node_kind=? AND membership.node_id=?');
    expect(moc).not.toContain('10_000');
    expect(organizationContract).not.toContain('recordMoc');
    expect(organizationStore).toContain('private scheduleMocTopicProjection(');
    expect(organizationStore).toContain('private scheduleMocCollectionProjections(');
    expect(productionSources().filter((path) => readFileSync(path, 'utf8').includes('.listOpen('))).toEqual([]);
  });
});
