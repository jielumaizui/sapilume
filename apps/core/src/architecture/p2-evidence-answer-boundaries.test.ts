import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');
const read = (path: string): string => readFileSync(resolve(repositoryRoot, path), 'utf8');

function productionSources(): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      if (['dist', 'node_modules'].includes(entry)) continue;
      const path = resolve(directory, entry);
      if (statSync(path).isDirectory()) visit(path);
      else if (['.ts', '.tsx'].includes(extname(path)) && !/\.test\.[^.]+$/u.test(path)) {
        files.push(readFileSync(path, 'utf8'));
      }
    }
  };
  visit(resolve(repositoryRoot, 'apps'));
  return files;
}

describe('P2-04D Evidence Answer ownership boundaries', () => {
  it('keeps one answer owner, one wire schema and no persisted quote copy', () => {
    const sources = productionSources();
    const contract = read('apps/core/src/modules/context/evidence-answer-contract.ts');
    const stage = read('apps/core/src/modules/context/evidence-answer-stage.ts');
    const repository = read('apps/core/src/adapters/sqlite/context-repository.ts');
    const explanation = read('apps/core/src/adapters/sqlite/context-repository-explanation.ts');
    const wire = read('apps/core/src/adapters/loopback-http/contracts/context.ts');
    const discoveryRoute = read('apps/core/src/adapters/loopback-http/discovery-routes.ts');
    const migration = read('db/global-migrations/0026_evidence_answer_qualification.sql');

    expect(sources.filter((source) => source.includes('class EvidenceAnswerStage'))).toHaveLength(1);
    expect(sources.filter((source) => source.includes('class OpenAiCompatibleEvidenceAnswerAdapter'))).toHaveLength(1);
    expect(contract).toContain('export const EvidenceAnswerSchema =');
    expect(wire).toContain('EvidenceAnswerResponseSchema = EvidenceAnswerSchema');
    expect(repository).toContain('validateEvidenceAnswer');
    expect(explanation).toContain('EvidenceAnswerSchema.safeParse(value)');
    expect(stage).toContain("from '../../support/canonical-json.js'");
    expect(stage).not.toContain('function canonicalJson');
    expect(discoveryRoute).toContain('const { cognitionRetrieval, evidenceAnswer, ...groups } = results');
    expect(migration).not.toMatch(/\bquote\s+TEXT\b/iu);
    expect(migration).toContain('ct_context_evidence_answer_citations');
    expect(migration).toContain('qualification_sequence INTEGER PRIMARY KEY AUTOINCREMENT');
  });
});
