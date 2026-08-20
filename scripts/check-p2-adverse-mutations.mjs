import { readdirSync } from 'node:fs';
import { runP2AdverseMutationGate } from './p2-adverse-mutation-runner.mjs';

const mutationDirectory = new URL('./p2-adverse-mutations/', import.meta.url);
const mutationGroups = await Promise.all(
  readdirSync(mutationDirectory)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map(async (name) => {
      const loaded = await import(new URL(name, mutationDirectory));
      if (!Array.isArray(loaded.mutations)) {
        throw new Error(`${name}: mutation module must export an array named mutations`);
      }
      return loaded.mutations;
    }),
);

const inlineMutations = [
  {
    name: 'directory post-read identity',
    target: 'apps/core/src/modules/source-evidence/source-directory-scan-fs.ts',
    search: 'const after = await handle.stat({ bigint: true });',
    replacement: 'const after = before;',
    suite: 'src/adapters/sqlite/global-source-directory.test.ts',
  },
  {
    name: 'office capability launcher',
    target: 'apps/core/src/modules/source-evidence/office-worker-pool.ts',
    search: 'const launch = officeWorkerLaunch(this.entryPath, stagingDir, OFFICE_WORKER_MEMORY_MB);',
    replacement: [
      'const launch = {',
      '      execPath: process.execPath,',
      '      execArgv: [],',
      '      env: { ...process.env, SAPILUME_OFFICE_STAGING_DIR: stagingDir },',
      '    };',
    ].join('\n'),
    suite: 'src/modules/source-evidence/office-worker-pool.test.ts',
  },
  {
    name: 'history page validation consumer',
    target: 'apps/core/src/modules/source-evidence/source-conversation-history.ts',
    search: 'const { page, bytes: pageBytes } = validateHistoryEventPage(reported, cursor, maxBytes);',
    replacement: 'const { page, bytes: pageBytes } = { page: reported, bytes: 0 };',
    suite: 'src/modules/source-evidence/source-conversation-history.test.ts',
  },
  {
    name: 'model send-time destination binding',
    target: 'apps/core/src/adapters/remote-model/openai-compatible-transport.ts',
    search: '  assertOpenAiCompatibleTransportConfig(config);',
    replacement: '  void config;',
    suite: 'src/adapters/cognition-model/openai-compatible-adapter.test.ts',
  },
  {
    name: 'model purpose grant matching',
    target: 'apps/core/src/modules/data-lifecycle/data-lifecycle-contract.ts',
    search: 'dimensionCovers(grantScope.modelPurpose, requestScope.modelPurpose) &&',
    replacement: 'true &&',
    suite: 'src/adapters/sqlite/global-data-lifecycle.test.ts',
  },
  {
    name: 'model response identity',
    target: 'apps/core/src/adapters/cognition-model/openai-compatible-adapter.ts',
    search: 'if (parsedEnvelope.data.model !== this.adapterConfig.modelId) {',
    replacement: 'if (false) {',
    suite: 'src/adapters/cognition-model/openai-compatible-adapter.test.ts',
  },
  {
    name: 'embedding response identity',
    target: 'apps/core/src/adapters/remote-model/openai-compatible-embedding-adapter.ts',
    search: 'if (envelope.data.model !== this.config.modelId) {',
    replacement: 'if (false) {',
    suite: 'src/adapters/remote-model/openai-compatible-embedding-adapter.test.ts',
  },
  {
    name: 'embedding role limits',
    target: 'db/global-migrations/0024_remote_reranker.sql',
    search: "      model_role = 'EMBEDDING'\n      AND json_extract(limits_json, '$.kind') = 'EMBEDDING'",
    replacement: "      model_role = 'LLM'\n      AND json_extract(limits_json, '$.kind') = 'EMBEDDING'",
    suite: 'src/application/model-profiles.test.ts',
  },
  {
    name: 'embedding historical credential owner',
    target: 'db/global-migrations/0016_embedding_vector_generation.sql',
    search: "  'com.sapilume.cognition-model.llm',",
    replacement: "  'com.sapilume.cognition-model.embedding',",
    suite: 'src/adapters/sqlite/global-schema-embedding-migration.test.ts',
  },
  {
    name: 'embedding role purpose binding',
    target: 'apps/core/src/application/model-profiles.ts',
    search: '  EMBEDDING: [EMBEDDING_INDEX_MODEL_PURPOSE, EMBEDDING_QUERY_MODEL_PURPOSE],',
    replacement: '  EMBEDDING: [EMBEDDING_INDEX_MODEL_PURPOSE],',
    suite: 'src/adapters/loopback-http/data-lifecycle-model-purpose.test.ts',
  },
  {
    name: 'reranker role purpose binding',
    target: 'apps/core/src/application/model-profiles.ts',
    search: '  RERANKER: [RERANK_MODEL_PURPOSE],',
    replacement: '  RERANKER: [],',
    suite: 'src/adapters/loopback-http/data-lifecycle-model-purpose.test.ts',
  },
  {
    name: 'exact model grant ambiguity rejection',
    target: 'apps/core/src/modules/data-lifecycle/data-lifecycle.ts',
    search: 'eligibility.eligible && eligibility.matchedGrants.length === 1',
    replacement: 'eligibility.eligible && eligibility.matchedGrants.length > 0',
    suite: 'src/modules/cognition/cognition-model-permission.test.ts',
  },
  {
    name: 'exact model grant creation generation',
    target: 'apps/core/src/modules/data-lifecycle/data-lifecycle.ts',
    search: '? (eligibility.matchedGrants[0] ?? null)',
    replacement: '? ({ ...eligibility.matchedGrants[0]!, generation: eligibility.generation })',
    suite: 'src/modules/context/embedding-query-stage.test.ts',
  },
  {
    name: 'vector head watermark fence',
    target: 'apps/core/src/modules/context/cognition-vector-generation.ts',
    search: '      heads.watermark !== generation.cognitionWatermark ||',
    replacement: '      false ||',
    suite: 'src/modules/context/cognition-vector-generation.test.ts',
  },
  {
    name: 'vector exact eligible set',
    target: 'apps/core/src/adapters/sqlite/cognition-vector-store.ts',
    search: 'AND item.revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))',
    replacement: 'AND 1 = 1',
    suite: 'src/modules/context/cognition-vector-generation.test.ts',
  },
  {
    name: 'vector restore discard',
    target: 'apps/core/src/adapters/sqlite/backup-restore-support.ts',
    search: "  db.run('DELETE FROM app_cognition_vector_generations');",
    replacement: "  db.run('DELETE FROM app_cognition_vector_generations WHERE 0');",
    suite: 'src/composition/backup-restore.test.ts',
  },
  {
    name: 'vector terminal generation cleanup',
    target: 'apps/core/src/adapters/sqlite/cognition-vector-store.ts',
    search: "`DELETE FROM app_cognition_vector_generations WHERE status IN ('FAILED', 'RETIRED')`",
    replacement: "`DELETE FROM app_cognition_vector_generations WHERE 0`",
    suite: 'src/modules/context/cognition-vector-generation.test.ts',
  },
  {
    name: 'retained uninstall model credential ownership',
    target: 'apps/core/src/adapters/sqlite/retained-uninstall-repository.ts',
    search: "...models.filter((row): row is ModelCredentialRow & { credential_ref: string } => row.credential_ref !== null).map((row) => ({",
    replacement: '...models.filter((_row) => false).map((row) => ({',
    suite: 'src/adapters/sqlite/retained-uninstall-repository.test.ts',
  },
  {
    name: 'retrieval influence eligibility',
    target: 'apps/core/src/modules/context/retrieval-eligibility-sql.ts',
    search: `WHEN NOT EXISTS (
      SELECT 1 FROM json_each(revision.allowed_influence_json) WHERE value = 'RETRIEVAL'
    ) THEN 'INFLUENCE_NOT_RETRIEVAL'`,
    replacement: "WHEN 0 THEN 'INFLUENCE_NOT_RETRIEVAL'",
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
  },
  {
    name: 'retrieval snapshot digest membership',
    target: 'apps/core/src/modules/context/worker/context-worker-selection.ts',
    search: '    .update(eligibleRelationJson)\n',
    replacement: "    .update('')\n",
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
  },
  {
    name: 'retrieval relation final eligible identity',
    target: 'apps/core/src/modules/context/worker/context-worker-selection.ts',
    search: '     FROM bounded JOIN eligible USING (revision_id)\n',
    replacement: '     FROM bounded JOIN eligible ON 1 = 1\n',
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
  },
  {
    name: 'retrieval accepted relation lifecycle',
    target: 'apps/core/src/modules/context/worker/context-worker-selection.ts',
    search: "         ON relation.lifecycle_state = 'ACTIVE'\n",
    replacement: '         ON 1 = 1\n',
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
  },
  {
    name: 'retrieval deletion generation final fence',
    target: 'apps/core/src/adapters/sqlite/context-repository.ts',
    search: "    if (deletionGeneration !== prepared.retrievalTrace.deletionGeneration) return 'INDEX_STALE';",
    replacement: "    if (false) return 'INDEX_STALE';",
    suite: 'src/modules/context/global-context.test.ts',
  },
  {
    name: 'context grant-set generation is not a grant creation generation',
    target: 'apps/core/src/adapters/sqlite/context-repository.ts',
    search: `         AND user_id = ?\`,
      prepared.request.userId,
    );`,
    replacement: `         AND user_id = ? AND generation = ?\`,
      prepared.request.userId,
      prepared.request.contextPermissionGeneration,
    );`,
    suite: 'src/modules/context/global-context.test.ts',
  },
  {
    name: 'global search context watermark final fence',
    target: 'apps/core/src/support/read-models/global-discovery-read-model.ts',
    search: 'owner.context_watermark !== selection.contextWatermark',
    replacement: 'false',
    suite: 'src/support/read-models/global-discovery-read-model.test.ts',
  },
  {
    name: 'global search deletion watermark final fence',
    target: 'apps/core/src/support/read-models/global-discovery-read-model.ts',
    search: 'deletionGeneration !== selection.retrievalTrace.deletionGeneration',
    replacement: 'false',
    suite: 'src/support/read-models/global-discovery-read-model.test.ts',
  },
  {
    name: 'vector eligible-set capacity classification',
    target: 'apps/core/src/adapters/sqlite/cognition-vector-store.ts',
    search: "throw new CognitionVectorQueryCapacityExceeded('eligible revision set exceeds its byte bound');",
    replacement: "throw new CognitionVectorStoreCorrupt('eligible revision set exceeds its byte bound');",
    suite: 'src/modules/context/cognition-vector-generation.test.ts',
  },
  {
    name: 'live search retrieval trace cannot claim historical snapshot',
    target: 'apps/core/src/adapters/loopback-http/contracts/retrieval-trace.ts',
    search: `export const LiveRetrievalTraceResponseSchema = RetrievalTraceResponseSchema.extend({
  eligibilityDigest: z.string().regex(/^[0-9a-f]{64}$/),`,
    replacement: `export const LiveRetrievalTraceResponseSchema = RetrievalTraceResponseSchema.extend({
  eligibilityDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),`,
    suite: 'src/adapters/loopback-http/global-wire-contract.test.ts',
  },
  {
    name: 'embedding query post-egress grant fence',
    target: 'apps/core/src/modules/context/embedding-query-stage.ts',
    search: `if (!this.sameAccess(admission, access.permissionId, access.permissionGeneration)) {
        return { state: 'DISABLED_STALE', prepared: null };
      }
      return {
        state: 'USED',`,
    replacement: `if (false) {
        return { state: 'DISABLED_STALE', prepared: null };
      }
      return {
        state: 'USED',`,
    suite: 'src/modules/context/embedding-query-stage.test.ts',
  },
  {
    name: 'reranker pre-egress owner eligibility fence',
    target: 'apps/core/src/modules/context/reranker-stage.ts',
    search: `    const preEgress = await this.recheck(input.recheckEligibility);
    if (preEgress !== 'CURRENT') return this.preserveLocalOrder(input.selection, preEgress);`,
    replacement: `    const preEgress = 'CURRENT' as const;
    void input.recheckEligibility;`,
    suite: 'src/modules/context/reranker-stage.test.ts',
  },
  {
    name: 'reranker post-egress owner eligibility fence',
    target: 'apps/core/src/modules/context/reranker-stage.ts',
    search: `      const postEgress = await this.recheck(input.recheckEligibility);
      if (postEgress !== 'CURRENT') {
        return this.preserveLocalOrder(input.selection, postEgress, candidates.length, receipt);
      }`,
    replacement: `      const postEgress = 'CURRENT' as const;`,
    suite: 'src/modules/context/reranker-stage.test.ts',
  },
  {
    name: 'reranker score is the order owner',
    target: 'apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts',
    search: 'right.relevance_score - left.relevance_score ||',
    replacement: '0 ||',
    suite: 'src/adapters/remote-model/openai-compatible-reranker-adapter.test.ts',
  },
  {
    name: 'reranker exact response alias set',
    target: 'apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts',
    search: '      returnedAliases.some((alias) => !aliases.has(alias))',
    replacement: '      false',
    suite: 'src/adapters/remote-model/openai-compatible-reranker-adapter.test.ts',
  },
  {
    name: 'reranker canonical receipt owner',
    target: 'apps/core/src/modules/context/retrieval-rerank-receipt.ts',
    search: '  return canonicalJson({',
    replacement: '  return JSON.stringify({',
    suite: 'src/modules/context/retrieval-rerank-receipt.test.ts',
  },
  {
    name: 'model capability canonical JSON owner',
    target: 'apps/core/src/application/model-profiles.ts',
    search: '.update(canonicalJson({',
    replacement: '.update(JSON.stringify({',
    suite: 'src/application/model-profiles.test.ts',
  },
  {
    name: 'Codex plugin definition canonical JSON owner',
    target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
    search: ".update(canonicalJson(definition), 'utf8')",
    replacement: ".update(JSON.stringify(definition), 'utf8')",
    suite: 'src/adapters/codex/codex-plugin-probe.test.ts',
  },
  {
    name: 'reranker current candidate eligibility',
    target: 'apps/core/src/modules/context/worker/context-worker-selection.ts',
    search: '      !exactCandidateRefsEligible(db, request, request.recheckedAtMs)',
    replacement: '      false',
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
  },
  {
    name: 'Reranker degradation remains visible in Search UI',
    target: 'apps/control-center/src/app/retrieval-degradation.ts',
    search: 'RERANK_MESSAGES[trace.rerankState]',
    replacement: 'undefined',
    suite: 'src/app/retrieval-degradation.test.ts',
    package: '@sapilume/control-center',
  },
  {
    name: 'vector exact grant generation fence',
    target: 'apps/core/src/modules/context/worker/context-worker-selection.ts',
    search: '    matching[0]!.generation === generation;',
    replacement: '    true;',
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
  },
  {
    name: 'vector exact grant ambiguity rejection',
    target: 'apps/core/src/modules/context/worker/context-worker-selection.ts',
    search: '  return matching.length === 1 &&',
    replacement: '  return matching.length > 0 &&',
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
  },
  {
    name: 'reranker migration keeps revoked vector proof stale',
    target: 'db/global-migrations/0024_remote_reranker.sql',
    search: "      AND grant.use_kind = 'MODEL_PROCESSING' AND grant.state = 'granted'\n  );",
    replacement: "      AND grant.use_kind = 'MODEL_PROCESSING'\n  );",
    suite: 'src/adapters/sqlite/global-schema-reranker-migration.test.ts',
  },
  {
    name: 'global search final eligibility recheck',
    target: 'apps/core/src/support/read-models/global-discovery-read-model.ts',
    search: 'if (current === null) throw new ContextIndexStale();',
    replacement: 'if (false) throw new ContextIndexStale();',
    suite: 'src/support/read-models/global-discovery-read-model.test.ts',
  },
  {
    name: 'historical retrieval trace honesty',
    target: 'db/global-migrations/0017_hybrid_retrieval_trace.sql',
    search: "       'UNAVAILABLE_HISTORICAL'\nFROM ct_context_packs;",
    replacement: "       'DISABLED_INDEX'\nFROM ct_context_packs;",
    suite: 'src/adapters/sqlite/global-schema-hybrid-retrieval-migration.test.ts',
  },
  {
    name: 'live retrieval trace cannot claim historical unavailability',
    target: 'db/global-migrations/0023_retrieval_eligibility_snapshot.sql',
    search: `WHEN NEW.eligibility_digest IS NULL
  OR NEW.deletion_generation IS NULL
  OR NEW.rejection_counts_json IS NULL
  OR NEW.lexical_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.vector_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.relation_state = 'UNAVAILABLE_HISTORICAL'`,
    replacement: 'WHEN 0',
    suite: 'src/adapters/sqlite/global-schema-retrieval-snapshot-migration.test.ts',
  },
  {
    name: 'historical rerank trace honesty',
    target: 'db/global-migrations/0024_remote_reranker.sql',
    search: "       relation_candidate_count, relation_state, 0, 'UNAVAILABLE_HISTORICAL', NULL",
    replacement: "       relation_candidate_count, relation_state, 0, 'DISABLED_PROFILE', NULL",
    suite: 'src/adapters/sqlite/global-schema-reranker-migration.test.ts',
  },
  {
    name: 'consolidation post-egress grant generation fence',
    target: 'apps/core/src/modules/cognition/cognition-remote-permission-fence.ts',
    search: '    grant.generation === snapshot.permissionGeneration) return true;',
    replacement: '    true) return true;',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'consolidation final current-head fence',
    target: 'apps/core/src/modules/cognition/cognition-consolidation-worker.ts',
    search: "      head.isCurrentHead && head.lifecycle === 'ACTIVE' && !head.deleted,",
    replacement: "      true && head.lifecycle === 'ACTIVE' && !head.deleted,",
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'consolidation final evidence eligibility fence',
    target: 'apps/core/src/modules/cognition/cognition-consolidation-worker.ts',
    search: '    return spans.length === refs.length && spans.every((span) => span.eligibleForCognition);',
    replacement: '    return spans.length === refs.length;',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'consolidation final deletion-generation fence',
    target: 'apps/core/src/modules/cognition/cognition-consolidation-worker.ts',
    search: '    if (this.provenance.barrierTripped(refs, generation)) {',
    replacement: '    if (false) {',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'consolidation allowed-influence cut',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: '        cut === null ? values : values.filter((value) => cut.allowedInfluence.includes(value)),',
    replacement: '        values,',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'consolidation dynamic deny union',
    target: 'apps/core/src/modules/cognition/cognition-consolidation-worker.ts',
    search: '      ...this.dependencies.repository.currentConsolidationDeniedAgentIds(cut.inputRevisionIds),',
    replacement: '      ...[],',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'consolidation persisted deny bound',
    target: 'db/global-migrations/0019_cognition_consolidation_operation.sql',
    search: '    AND json_array_length(denied_agent_ids_json) <= 64',
    replacement: '    AND json_array_length(denied_agent_ids_json) <= 640',
    suite: 'src/adapters/sqlite/global-schema-consolidation-migration.test.ts',
  },
  {
    name: 'consolidation immutable cut',
    target: 'db/global-migrations/0019_cognition_consolidation_operation.sql',
    search: 'BEFORE UPDATE ON cg_consolidation_cuts',
    replacement: 'BEFORE UPDATE OF cut_id ON cg_consolidation_cuts',
    suite: 'src/adapters/sqlite/global-schema-consolidation-migration.test.ts',
  },
  {
    name: 'consolidation Source revision boundary',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: '    const revisionWindow = new Set(request.spans.map((span) => span.sourceRevisionId));',
    replacement: `    const revisionWindow = new Set([
      ...request.spans.map((span) => span.sourceRevisionId),
      ...request.candidateRevisions.map((candidate) => candidate.revisionId),
    ]);`,
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'consolidation provider strict judgment schema',
    target: 'apps/core/src/adapters/cognition-model/model-output-schema.ts',
    search: "    required.push('consolidationJudgment');",
    replacement: '    void required;',
    suite: 'src/adapters/cognition-model/model-output-schema.test.ts',
  },
  {
    name: 'semantic relation mixed SAME boundary',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: '(sameCount > 0 && sameCount !== interpretation.relations.length) ||',
    replacement: 'false ||',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'multi-head merge consolidation-only boundary',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: '(sameCount > 1 && !consolidating)',
    replacement: 'false',
    suite: 'src/adapters/sqlite/global-cognition-owner.test.ts',
  },
  {
    name: 'overlapping multi-head merge groups',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: '(relation) => claimedMergeParents.has(relation.revisionId),',
    replacement: '() => false,',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'semantic relation judgment duplicate identity',
    target: 'db/global-migrations/0020_semantic_relation_multi_head_merge.sql',
    search: "GROUP BY json_extract(value, '$.revisionId') HAVING COUNT(*) > 1",
    replacement: "GROUP BY json_extract(value, '$.revisionId') HAVING COUNT(*) > 8",
    suite: 'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
  },
  {
    name: 'semantic relation judgment required kind',
    target: 'db/global-migrations/0020_semantic_relation_multi_head_merge.sql',
    search: "COALESCE(json_extract(judgment.value, '$.kind'), '') NOT IN (",
    replacement: "json_extract(judgment.value, '$.kind') NOT IN (",
    suite: 'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
  },
  {
    name: 'retired singular relation insert path',
    target: 'db/global-migrations/0020_semantic_relation_multi_head_merge.sql',
    search: "THEN RAISE(ABORT, 'historical relation metadata is read-only') END;",
    replacement: 'THEN NULL END;',
    suite: 'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
  },
  {
    name: 'historical singular relation immutability',
    target: 'db/global-migrations/0020_semantic_relation_multi_head_merge.sql',
    search: `BEFORE UPDATE OF historical_relation_kind, historical_relation_revision_id,
  historical_relation_confidence, historical_relation_explanation ON cg_interpretations`,
    replacement: 'BEFORE UPDATE OF historical_relation_kind ON cg_interpretations',
    suite: 'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
  },
  {
    name: 'multiple relation candidates per interpretation',
    target: 'db/global-migrations/0020_semantic_relation_multi_head_merge.sql',
    search: 'UNIQUE (interpretation_id, to_revision_id, relation_type)',
    replacement: 'UNIQUE (interpretation_id)',
    suite: 'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
  },
  {
    name: 'multi-head lineage includes every parent',
    target: 'apps/core/src/adapters/sqlite/cognition-semantic-merge-store.ts',
    search: "SELECT ?, json_extract(value, '$.revisionId'), 'MERGES', ? FROM json_each(?)",
    replacement: "SELECT ?, json_extract(value, '$.revisionId'), 'REVISES', ? FROM json_each(?)",
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'multi-head active count convergence',
    target: 'apps/core/src/adapters/sqlite/cognition-repository.ts',
    search: '    this.advanceActiveHeadCount(-(parents.length - 1));',
    replacement: '    void parents;',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'multiple admitted semantic relation writes',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: 'for (const candidate of decision.relationCandidates.filter((entry) => entry.admitted)) {',
    replacement: 'for (const candidate of decision.relationCandidates.slice(0, 1).filter((entry) => entry.admitted)) {',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'quality finding resolution from owner truth',
    target: 'apps/core/src/adapters/sqlite/cognition-quality-store.ts',
    search: "WHERE finding.status = 'OPEN' AND finding.finding_key > ? AND NOT EXISTS (",
    replacement: "WHERE 0 AND finding.finding_key > ? AND NOT EXISTS (",
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
  },
  {
    name: 'future quality attention visibility',
    target: 'apps/core/src/support/needs-attention.ts',
    search: "WHERE issue.state = 'open' AND issue.active_from_ms <= ? AND issue.updated_at_ms <= ?",
    replacement: "WHERE issue.state = 'open' AND issue.active_from_ms >= ? AND issue.updated_at_ms <= ?",
    suite: 'src/support/needs-attention.test.ts',
  },
  {
    name: 'NeedsAttention default page bound',
    target: 'apps/core/src/support/needs-attention.ts',
    search: 'const limit = input.limit ?? NEEDS_ATTENTION_PAGE_LIMIT;',
    replacement: 'const limit = input.limit ?? 45;',
    suite: 'src/support/needs-attention.test.ts',
  },
  {
    name: 'NeedsAttention detail response bound',
    target: 'apps/core/src/support/needs-attention.ts',
    search: 'const NEEDS_ATTENTION_DETAIL_MAX_BYTES = 1_536;',
    replacement: 'const NEEDS_ATTENTION_DETAIL_MAX_BYTES = 15_360;',
    suite: 'src/support/needs-attention.test.ts',
  },
  {
    name: 'NeedsAttention HTTP cursor propagation',
    target: 'apps/core/src/adapters/loopback-http/system-routes.ts',
    search: "parsed.data.cursor === undefined ? {} : { cursor: parsed.data.cursor },",
    replacement: '{}',
    suite: 'src/adapters/loopback-http/server-security.test.ts',
  },
  {
    name: 'NeedsAttention visible keyset index',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: 'ON app_needs_attention (state, updated_at_ms DESC, issue_id DESC);',
    replacement: 'ON app_needs_attention (state, active_from_ms, updated_at_ms DESC, issue_id DESC);',
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
  },
  {
    name: 'quality conflict sparse-scan index',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: "WHERE lifecycle_state = 'ACTIVE' AND relation_type = 'CONTRADICTS';",
    replacement: "WHERE lifecycle_state = 'ACTIVE' AND relation_type = 'SUPPORTS';",
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
  },
  {
    name: 'unchanged quality sweep watermark shortcut',
    target: 'apps/core/src/adapters/sqlite/cognition-quality-store.ts',
    search: 'state.last_cognition_watermark === watermarks.cognition',
    replacement: 'false',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
  },
  {
    name: 'scheduled Hive receipt promotion',
    target: 'apps/core/src/support/read-models/read-model-store.ts',
    search: "for (const space of ['hive', 'garden'] as const)",
    replacement: "for (const space of ['garden'] as const)",
    suite: 'src/support/read-models/global-read-models.test.ts',
  },
  {
    name: 'Hive quality summary consumer',
    target: 'apps/core/src/support/read-models/cognition-hive-read-model.ts',
    search: 'ON quality.cognition_id = cognition.cognition_id',
    replacement: 'ON 1 = 0',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
  },
  {
    name: 'future Hive receipt does not suppress current quality refresh',
    target: 'apps/core/src/adapters/sqlite/cognition-quality-store.ts',
    search: "WHERE receipt.status IN ('pending', 'scheduled') AND receipt.due_at_ms <= ?`",
    replacement: "WHERE receipt.status IN ('pending', 'scheduled')`",
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
  },
  {
    name: 'quality current head advance',
    target: 'apps/core/src/adapters/sqlite/cognition-quality-current-index.ts',
    search: 'ON CONFLICT(finding_key) DO UPDATE SET finding_version=excluded.finding_version',
    replacement: 'ON CONFLICT(finding_key) DO NOTHING',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
  },
  {
    name: 'quality current membership immutable fact match',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: 'AND finding.status = NEW.status',
    replacement: 'AND 1 = 1',
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
  },
  {
    name: 'quality cognition summary membership match',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: 'expected.open_finding_count=NEW.open_finding_count',
    replacement: '1 = 1',
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
  },
  {
    name: 'MOC topic projection receipt',
    target: 'apps/core/src/adapters/sqlite/cognition-organization-store.ts',
    search: "ownerKind: 'MOC_TOPIC',",
    replacement: "ownerKind: 'COGNITION',",
    suite: 'src/adapters/sqlite/global-cognition-organization.test.ts',
  },
  {
    name: 'quality finding immutability',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: 'BEFORE UPDATE ON cg_quality_finding_versions',
    replacement: 'BEFORE DELETE ON cg_quality_finding_versions',
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
  },
  {
    name: 'Hive active quality freshness',
    target: 'apps/core/src/modules/cognition/cognition-quality-contract.ts',
    search: 'summary.firstActiveFromMs <= evaluatedAtMs',
    replacement: 'summary.firstActiveFromMs < evaluatedAtMs',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
  },
  {
    name: 'MOC late detail invalidation',
    target: 'apps/control-center/src/features/cognition-hive/CognitionMocPanel.tsx',
    search: `  const loadDetail = async (
    node: MocNode,
    nextMembershipCursor: string | null,
    nextRelationCursor: string | null,
  ) => {
    request.current?.abort();`,
    replacement: `  const loadDetail = async (
    node: MocNode,
    nextMembershipCursor: string | null,
    nextRelationCursor: string | null,
  ) => {`,
    package: '@sapilume/control-center',
    suite: 'src/features/cognition-hive/CognitionMocPanel.test.tsx',
  },
  {
    name: 'MOC active membership count refresh',
    target: 'apps/core/src/support/read-models/cognition-moc-read-model.ts',
    search: `  applyCognitionVisibility(cognitionIds: readonly string[]): void {
    const ids = [...new Set(cognitionIds)];
    if (ids.length === 0) return;`,
    replacement: `  applyCognitionVisibility(cognitionIds: readonly string[]): void {
    const ids = [...new Set(cognitionIds)];
    return;`,
    suite: 'src/adapters/sqlite/global-cognition-organization.test.ts',
  },
  {
    name: 'quality immutable cognition membership binding',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: 'AND membership.cognition_id = NEW.cognition_id',
    replacement: 'AND 1 = 1',
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
  },
  {
    name: 'NeedsAttention exact projected quality version',
    target: 'apps/core/src/support/needs-attention.ts',
    search: 'AND finding.finding_version=issue.quality_finding_version',
    replacement: 'AND finding.finding_version=(SELECT finding_version FROM cg_quality_finding_heads WHERE finding_key=issue.object_key)',
    suite: 'src/support/needs-attention.test.ts',
  },
  {
    name: 'model receipt operation round uniqueness',
    target: 'db/global-migrations/0022_cognition_model_receipt_binding.sql',
    search: 'CREATE UNIQUE INDEX cg_model_calls_operation_round',
    replacement: 'CREATE INDEX cg_model_calls_operation_round',
    suite: 'src/adapters/sqlite/global-schema-model-receipt-binding-migration.test.ts',
  },
  {
    name: 'interpretation exact model receipt binding',
    target: 'db/global-migrations/0022_cognition_model_receipt_binding.sql',
    search: '      AND call.operation_id = NEW.operation_id\n      AND call.round_no = NEW.round_no',
    replacement: '      AND 1 = 1\n      AND call.round_no = NEW.round_no',
    suite: 'src/adapters/sqlite/global-schema-model-receipt-binding-migration.test.ts',
  },
  {
    name: 'successful model output exact call selection',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search: '           WHERE operation_id = ? AND model_call_id = ?',
    replacement: '           WHERE operation_id = ? OR model_call_id = ?',
    suite: 'src/adapters/sqlite/global-schema-model-receipt-binding-migration.test.ts',
  },
  {
    name: 'apply crash reuses successful model receipt',
    target: 'apps/core/src/modules/cognition/cognition-model-call-record.ts',
    search: '  if (repository.successfulModelOutput(operationId) === null) return false;',
    replacement: '  return false;',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
  },
  {
    name: 'durable runner foreign owner rejection',
    target: 'apps/core/src/support/durable-work/durable-work-runner.ts',
    search: '        claim.ownerId !== participant.participantId ||',
    replacement: '        false ||',
    suite: 'src/support/durable-work/durable-work-runner.test.ts',
  },
  {
    name: 'read model foreign owner rejection',
    target: 'apps/core/src/support/read-models/read-model-maintenance.ts',
    search: '      claim.ownerId !== this.participantId ||',
    replacement: '      false ||',
    suite: 'src/support/read-models/global-read-models.test.ts',
  },
  {
    name: 'session command invalidates older refresh',
    target: 'apps/control-center/src/session/SessionProvider.tsx',
    search: `  const replaceUserControl = useCallback((next: UserControlState) => {
    sessionEpoch.current += 1;`,
    replacement: `  const replaceUserControl = useCallback((next: UserControlState) => {`,
    package: '@sapilume/control-center',
    suite: 'src/session/SessionProvider.test.tsx',
  },
  {
    name: 'diagnostics command invalidates older refresh',
    target: 'apps/control-center/src/session/SessionProvider.tsx',
    search: `  const runDiagnosticsChecks = useCallback(async () => {
    const epoch = ++sessionEpoch.current;`,
    replacement: `  const runDiagnosticsChecks = useCallback(async () => {
    const epoch = sessionEpoch.current;`,
    package: '@sapilume/control-center',
    suite: 'src/session/SessionProvider.test.tsx',
  },
  {
    name: 'canonical JSON code-unit key order',
    target: 'apps/core/src/support/canonical-json.ts',
    search: '      .sort()',
    replacement: '      .sort((left, right) => left.localeCompare(right))',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
  },
];

runP2AdverseMutationGate([...inlineMutations, ...mutationGroups.flat()]);
