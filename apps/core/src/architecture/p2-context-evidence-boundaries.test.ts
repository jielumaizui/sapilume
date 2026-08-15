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
    const contract = read('apps/core/src/modules/context/context-contract.ts');
    const discovery = read('apps/core/src/support/read-models/global-discovery-read-model.ts');
    const wire = read('apps/core/src/adapters/loopback-http/contracts/context.ts');
    const migration = read('db/global-migrations/0025_context_exact_evidence_packaging.sql');
    const evidenceLinks = read(
      'apps/control-center/src/features/cognition-hive/ContextEvidenceLinks.tsx',
    );

    expect(context).toContain('this.dependencies.evidencePackager.package(candidateRefs)');
    expect(discovery).toContain('this.evidencePackager.package(selection.candidateRefs)');
    expect(packager).toContain("'CONTEXT_PACKAGING',");
    expect(cognition).toContain("'CONTEXT_ELIGIBILITY',");
    expect(packager).toContain('readExactEvidenceSpans(');
    expect(cognition).toContain('readExactEvidenceSpans(');
    expect(contract).toContain('CONTEXT_EVIDENCE_SPANS_PER_CANDIDATE_MAX = 100');
    expect(wire).toContain('CONTEXT_EVIDENCE_SPANS_PER_CANDIDATE_MAX');
    expect(packager).not.toMatch(/snippet|display.?cache/iu);
    expect(discovery).not.toContain('substr(revision.statement');
    expect(`${context}\n${cognition}`).not.toContain('inspectContextCandidate');
    expect(migration).not.toMatch(/\bquote\s+TEXT\b/iu);
    expect(migration).toContain('ct_context_pack_evidence_spans');
    expect(migration).toContain("DEFAULT 'UNAVAILABLE_HISTORICAL'");
    expect(evidenceLinks).toContain("kind: 'source', id: span.sourceId, evidenceSpanId: span.evidenceSpanId");
  });
});
