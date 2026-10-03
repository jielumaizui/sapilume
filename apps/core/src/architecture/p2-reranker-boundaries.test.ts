import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');
const read = (path: string): string => readFileSync(resolve(repositoryRoot, path), 'utf8');

describe('P2-04B Reranker ownership boundaries', () => {
  it('keeps shared model contracts on one owner and removes superseded paths', () => {
    const modelProfiles = read('apps/core/src/application/model-profiles.ts');
    const dataLifecycleRoutes = read('apps/core/src/adapters/loopback-http/data-lifecycle-routes.ts');
    const codexPluginProbe = read('apps/core/src/adapters/codex/codex-plugin-probe.ts');
    const userControlContract = read('apps/core/src/modules/user-control/user-control-contract.ts');
    const rerankerPort = read('apps/core/src/modules/context/reranker-model-port.ts');
    const aliasOwner = read('apps/core/src/modules/context/opaque-model-request-alias.ts');
    const adapter = read('apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts');
    const modelCard = read('apps/control-center/src/features/settings/ModelProfileCard.tsx');
    const workerProtocol = read('apps/core/src/modules/context/worker/context-worker-protocol.ts');

    const canonicalJsonImport = /from ['"](?:\.\.\/)+support\/canonical-json\.js['"]/;
    expect(modelProfiles).toMatch(canonicalJsonImport);
    expect(modelProfiles).not.toContain('function canonicalJson(');
    expect(codexPluginProbe).toMatch(canonicalJsonImport);
    expect(codexPluginProbe).not.toContain('function canonicalJson(');
    expect(codexPluginProbe).not.toContain('function canonicalize(');

    const purposeCatalog = read('apps/core/src/modules/user-control/model-purpose-catalog.ts');
    expect(modelProfiles).toContain("from '../modules/user-control/model-purpose-catalog.js'");
    expect(modelProfiles).not.toContain('const MODEL_PURPOSES_BY_ROLE');
    expect(purposeCatalog).toContain("RERANK: { owner: 'CT', roles: ['RERANKER'] }");
    expect(purposeCatalog).toContain("EVOLUTION_EVALUATION: { owner: 'EV', roles: ['LLM', 'EMBEDDING', 'RERANKER'] }");
    expect(dataLifecycleRoutes).toContain('assertModelProcessingProfile(options.userControl.listCognitionModelProfiles()');
    expect(read('apps/core/src/application/model-processing-authorization.ts')).toContain('modelPurposesForProfileRole(profile.role)');
    expect(dataLifecycleRoutes).not.toContain('RERANK_MODEL_PURPOSE');

    expect(userControlContract).toContain('export const RERANKER_CANDIDATE_LIMIT_MAX = 100;');
    expect(rerankerPort).not.toContain('RERANKER_CANDIDATE_MAX_COUNT');
    expect(modelCard).toContain('max={RERANKER_CANDIDATE_LIMIT_MAX}');
    expect(aliasOwner).toContain('export const OPAQUE_MODEL_REQUEST_ALIAS_PATTERN');
    expect(adapter).toContain('z.string().regex(OPAQUE_MODEL_REQUEST_ALIAS_PATTERN)');
    expect(adapter).not.toContain('/^r1\\.');

    expect(workerProtocol).not.toContain('selectedAtMs');
    expect(existsSync(resolve(repositoryRoot, 'apps/control-center/src/features/settings/ModelRoleUnavailableCard.tsx'))).toBe(false);
  });
});
