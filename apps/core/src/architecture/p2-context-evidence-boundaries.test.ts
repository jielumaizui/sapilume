import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');
const read = (path: string): string => readFileSync(resolve(repositoryRoot, path), 'utf8');

describe('P2-04C exact Context evidence ownership boundaries', () => {
  it('keeps one packaging composition and removes superseded materialization paths', () => {
    const packager = read('apps/core/src/modules/context/context-evidence-packager.ts');
    const context = read('apps/core/src/modules/context/context.ts');
    const cognition = read('apps/core/src/modules/cognition/cognition-context-read-facade.ts');
    const sourceEvidence = read('apps/core/src/modules/source-evidence/source-evidence.ts');
    const discovery = read('apps/core/src/support/read-models/global-discovery-read-model.ts');
    const wire = read('apps/core/src/adapters/loopback-http/contracts/context.ts');
    const migration = read('db/global-migrations/0025_context_exact_evidence_packaging.sql');
    const evidenceLinks = read('apps/control-center/src/features/cognition-hive/ContextEvidenceLinks.tsx');

    expect(context).toContain('this.dependencies.evidencePackager.package(candidateRefs)');
    expect(discovery).toContain('this.evidencePackager.package(selection.candidateRefs)');
    expect(packager).toContain('this.dependencies.cognition.readCurrentWithEvidence(uniqueRevisionIds)');
    expect(cognition).toContain("this.readCurrentEvidence(revisionIds, 'CONTEXT_PACKAGING')");
    expect(cognition).toContain("this.readCurrentEvidence(revisionIds, 'CONTEXT_ELIGIBILITY').revisions");
    expect(packager).not.toContain('this.dependencies.sourceEvidence');
    expect(cognition).toMatch(/this\.dependencies\.sourceEvidence\.read\(\{\s*mode: 'EXACT_SPANS',\s*purpose,\s*evidenceSpanIds: allSpanIds,/u);
    expect(sourceEvidence).toContain('this.repository.transact(() => {');
    expect(sourceEvidence).toContain('offset += EVIDENCE_READ_MAX_SPANS');
    expect(wire).toContain('z.array(ContextEvidenceSpanResponseSchema).min(1)');
    expect(packager).not.toMatch(/snippet|display.?cache/iu);
    expect(discovery).not.toContain('substr(revision.statement');
    expect(`${context}\n${cognition}`).not.toContain('inspectContextCandidate');
    expect(migration).not.toMatch(/\bquote\s+TEXT\b/iu);
    expect(migration).toContain('ct_context_pack_evidence_spans');
    expect(migration).toContain("DEFAULT 'UNAVAILABLE_HISTORICAL'");
    expect(evidenceLinks).toMatch(/kind:\s*'source',\s*id:\s*span\.sourceId,\s*evidenceSpanId:\s*span\.evidenceSpanId/su);
  });

  it('keeps committed Source deletion barriers ahead of every content read', () => {
    const sourceEvidence = read('apps/core/src/modules/source-evidence/source-evidence.ts');
    const spanView = read('apps/core/src/modules/source-evidence/source-evidence-span-view.ts');
    const route = read('apps/core/src/adapters/loopback-http/sources-routes.ts');
    const oracle = read('apps/core/src/adapters/sqlite/global-data-lifecycle.test.ts');

    expect(sourceEvidence).toContain("import { evidenceSpanView, evidenceSpanViews, readableWebSource, webSpanView } from './source-evidence-span-view.js';");
    expect(spanView).toContain('repository.findWebSourceReadMetadata(sourceId, Date.now(), sourceRevisionId)');
    expect(spanView).toContain("(live || purpose === 'USER_INSPECTION')");
    expect(spanView).toContain('eligibleForCognition: live && view.eligibleForCognition');
    expect(spanView).toContain('eligibleForContext: live && view.eligibleForContext');
    expect(spanView).toContain("const readable = join.lifecycleState === 'ACTIVE' && content !== null && barrier === null;");
    expect(spanView).toContain('if (readable) {');
    expect(sourceEvidence.match(/source\?\.lifecycleState !== 'ACTIVE'/gu)).toHaveLength(2);
    expect(sourceEvidence).toContain("this.deletionBarriers.deletionBarrierFor('source', revision.sourceId) !== null");
    expect(sourceEvidence).toContain("this.deletionBarriers.deletionBarrierFor('source', source.sourceId) !== null");
    expect(route).toContain('quote: span.quote');
    expect(route).not.toContain('readContentObject');
    expect(oracle).toContain('resumes durable physical Source cleanup after an owner restart');
    expect(oracle).toContain("pendingDetail.source.lifecycleState).toBe('DELETE_PENDING')");
    expect(oracle).toContain('readFileDistillationWindow(imported.sourceRevisionId)).toBeNull()');
  });

  it('keeps export eligibility BLOB-free and export payload reads unique by content identity', () => {
    const contract = read('apps/core/src/modules/source-evidence/source-evidence-persistence-contract.ts');
    const repository = read('apps/core/src/adapters/sqlite/source-evidence-repository.ts');
    const sourceEvidence = read('apps/core/src/modules/source-evidence/source-evidence.ts');
    const composer = read('apps/core/src/composition/export-composer.ts');
    const oracle = read('apps/core/src/adapters/sqlite/global-source-evidence.test.ts');

    expect(contract).toContain('readContentObjectMetadata(contentIds: readonly string[]): SourceContentObjectMetadata[];');
    expect(repository).toContain('SELECT content_id, sha256, byte_length');
    expect(repository).not.toContain('SELECT content_id, sha256, byte_length, payload');
    expect(repository).toContain('WHERE content_id IN (${placeholders(ids.length)}) AND payload IS NOT NULL');
    expect(sourceEvidence).toContain('private selectExportEvidenceSpans(');
    expect(sourceEvidence).toContain('this.repository.readContentObjectMetadata(contentIds)');
    expect(sourceEvidence).toContain('if (!contents.has(join.contentId)) contents.set(join.contentId, this.repository.readContentObject(join.contentId));');
    expect(composer).toContain('sourceEvidence.measureExportEvidenceSpans({');
    expect(composer).toContain('sourceEvidence.exportEvidenceSpans({');
    expect(oracle).toContain('measures export eligibility without BLOB reads and loads each selected content once');
  });

  it('settles every human export resource and aggregates a cleanup failure behind the primary failure', () => {
    const composer = read('apps/core/src/composition/export-composer.ts');
    const oracle = read('apps/core/src/composition/export-composer.test.ts');

    expect(composer).toContain("import { cleanupAndRethrow, runAllCleanups } from '../support/resource-cleanup.js';");
    expect(composer).toContain('const settlements = [');
    expect(composer).toContain('this.operationInFlight = false;');
    expect(composer).toContain("active.externalSignal.removeEventListener('abort', active.onExternalAbort);");
    expect(composer).toContain('this.active = null;');
    expect(composer).toContain("cleanupAndRethrow(failure, 'human-readable export failed and cleanup was incomplete', settlements)");
    expect(composer).toContain("runAllCleanups('human-readable export cleanup was incomplete', settlements)");
    expect(oracle).toContain('settles run state and preserves both failures when staging cleanup fails');
    expect(oracle).toContain("expect.objectContaining<Partial<NodeJS.ErrnoException>>({ code: 'EACCES' })");
  });

  it('bounds every global search text projection with the response contract owner', () => {
    const discovery = read('apps/core/src/support/read-models/global-discovery-read-model.ts');
    const contract = read('apps/core/src/adapters/loopback-http/contracts/discovery.ts');
    const oracle = read('apps/core/src/support/read-models/global-discovery-read-model.test.ts');

    expect(discovery).toContain('export const GLOBAL_SEARCH_RESULT_TEXT_LIMIT = 512;');
    expect(discovery).toContain('title: row.title.slice(0, GLOBAL_SEARCH_RESULT_TEXT_LIMIT)');
    expect(discovery).toContain('detail: row.detail.slice(0, GLOBAL_SEARCH_RESULT_TEXT_LIMIT)');
    expect(contract).toContain('title: z.string().min(1).max(GLOBAL_SEARCH_RESULT_TEXT_LIMIT)');
    expect(contract).toContain('detail: z.string().max(GLOBAL_SEARCH_RESULT_TEXT_LIMIT)');
    expect(oracle).toContain('bounds legal Source folder paths before the global response schema boundary');
    expect(oracle).toContain("'Architecture'.padEnd(511, 'a')");
    expect(oracle).toContain("'Architecture'.padEnd(512, 'b')");
    expect(oracle).toContain("'Architecture'.padEnd(513, 'c')");
  });

  it('carries every reparented Source folder CAS revision through Core and the Control Center', () => {
    const persistence = read('apps/core/src/modules/source-evidence/source-evidence-persistence-contract.ts');
    const repository = read('apps/core/src/adapters/sqlite/source-organization-repository.ts');
    const sourceEvidence = read('apps/core/src/modules/source-evidence/source-evidence.ts');
    const route = read('apps/core/src/adapters/loopback-http/sources-routes.ts');
    const contract = read('apps/core/src/adapters/loopback-http/contracts/sources.ts');
    const client = read('apps/control-center/src/api/sources-client.ts');
    const page = read('apps/control-center/src/pages/SourcesPage.tsx');
    const state = read('apps/control-center/src/pages/source-folder-state.ts');
    const oracle = read('apps/control-center/src/pages/source-folder-state.test.ts');

    expect(persistence).toContain('): SourceFolderRecord[] | null;');
    expect(repository).toContain('if (current?.folderRevision !== input.expectedFolderRevision) return null;');
    expect(repository).not.toContain('if (current?.folderRevision !== input.expectedFolderRevision) return false;');
    expect(repository).toContain('RETURNING folder_id, parent_folder_id, display_name, folder_revision,');
    expect(sourceEvidence).toContain('): readonly SourceFolderRecord[] {');
    expect(route).toContain('reparentedFolders: reparentedFolders.map(sourceFolderResponse)');
    expect(contract).toContain('reparentedFolders: z.array(SourceFolderSchema),');
    expect(client).toContain('): Promise<SourceFolderDeleteResponse> {');
    expect(page).toContain('value: mergeDeletedSourceFolder(current.value, selectedFolder.folderId, deleted),');
    expect(state).toContain('reparented.get(folder.folderId) ?? folder');
    expect(state).toContain('if (!mergedIds.has(folder.folderId)) merged.push(folder);');
    expect(oracle).toContain('atomically installs the returned child CAS revisions for immediate follow-up commands');
    expect(oracle).toContain("expect(deleteOwner).not.toContain('sourceFolders(')");
  });
});
