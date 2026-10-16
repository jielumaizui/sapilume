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
    name: 'directory post-close path identity',
    target: 'apps/core/src/modules/source-evidence/source-directory-scan-fs.ts',
    search: 'const after = directoryScan.stat(input.parent, input.leaf);',
    replacement: "const after = { ...before, kind: 'FILE' };",
    suite: 'src/adapters/sqlite/global-source-directory.test.ts',
    testNamePattern: 'rejects a path replacement after the first fd read chunk with zero Source revision',
  },
  {
    name: 'directory Windows same-handle content stability',
    target: 'apps/core/src/modules/source-evidence/source-directory-scan-fs.ts',
    search: 'verification.compare(bytes, verified, verified + length, 0, length) !== 0',
    replacement: 'false',
    suite: 'src/adapters/sqlite/global-source-directory.test.ts',
    testNamePattern: 'rejects a same-inode overwrite after the first fd read chunk with zero Source revision',
  },
  {
    name: 'history page validation consumer',
    target: 'apps/core/src/modules/source-evidence/source-conversation-history.ts',
    search: 'const { page, bytes: pageBytes } = validateHistoryEventPage(reported, cursor, maxBytes);',
    replacement: 'const { page, bytes: pageBytes } = { page: reported, bytes: 0 };',
    suite: 'src/modules/source-evidence/source-conversation-history.test.ts',
    expectedFailureTestPattern: 'rejects invalid event .* before importing that page',
  },
  {
    name: 'model send-time destination binding',
    target: 'apps/core/src/adapters/remote-model/remote-model-transport.ts',
    search: '  assertRemoteModelTransportConfig(config);',
    replacement: '  void config;',
    suite: 'src/adapters/cognition-model/cognition-json-adapter.test.ts',
    expectedFailureTestPattern: 'rechecks the frozen destination at send time and emits no request after config drift',
  },
  {
    name: 'model purpose grant matching',
    target: 'apps/core/src/modules/data-lifecycle/data-lifecycle-contract.ts',
    search: 'dimensionCovers(grantScope.modelPurpose, requestScope.modelPurpose) &&',
    replacement: 'true &&',
    suite: 'src/adapters/sqlite/global-data-lifecycle.test.ts',
    expectedFailureTestPattern: 'matches Project-free grants and revokes them through one permission epoch',
  },
  {
    name: 'model response identity',
    target: 'apps/core/src/adapters/remote-model/llm-json-client.ts',
    search: 'if (model !== request.model)',
    replacement: 'if (false)',
    suite: 'src/adapters/remote-model/llm-json-client.test.ts',
    expectedFailureTestPattern:
      'rejects a response from a different model|^empty metadata cannot bypass model identity or answer validation: \\{"model":"wrong-model"\\}$',
  },
  {
    name: 'embedding response identity',
    target: 'apps/core/src/adapters/remote-model/openai-compatible-embedding-adapter.ts',
    search: 'if (envelope.data.model !== this.config.modelId) {',
    replacement: 'if (false) {',
    suite: 'src/adapters/remote-model/openai-compatible-embedding-adapter.test.ts',
    expectedFailureTestPattern: 'rejects malformed model/dimension/vector/index envelopes without a fallback',
  },
  {
    name: 'embedding role limits',
    target: 'db/global-migrations/0052_llm_protocols.sql',
    search: "      model_role = 'EMBEDDING'\n      AND json_extract(limits_json, '$.kind') = 'EMBEDDING'",
    replacement: "      model_role = 'LLM'\n      AND json_extract(limits_json, '$.kind') = 'EMBEDDING'",
    suite: 'src/application/model-profiles.test.ts',
    expectedFailureTestPattern: 'keeps Embedding and Reranker profiles independently verified, active and granted',
  },
  {
    name: 'embedding historical credential owner',
    target: 'db/global-migrations/0016_embedding_vector_generation.sql',
    search: "  'com.sapilume.cognition-model.llm',",
    replacement: "  'com.sapilume.cognition-model.embedding',",
    suite: 'src/adapters/sqlite/global-schema-embedding-migration.test.ts',
    expectedFailureTestPattern: 'keeps LLM limits and revokes unexecutable pre-0016 Embedding state',
  },
  {
    name: 'embedding role purpose binding',
    target: 'apps/core/src/modules/user-control/model-purpose-catalog.ts',
    search: "EMBEDDING_QUERY: { owner: 'CT', roles: ['EMBEDDING'] },",
    replacement: "EMBEDDING_QUERY: { owner: 'CT', roles: [] },",
    suite: 'src/adapters/loopback-http/data-lifecycle-model-purpose.test.ts',
    expectedFailureTestPattern: 'accepts only each live role consumer purpose',
  },
  {
    name: 'reranker role purpose binding',
    target: 'apps/core/src/modules/user-control/model-purpose-catalog.ts',
    search: "RERANK: { owner: 'CT', roles: ['RERANKER'] },",
    replacement: "RERANK: { owner: 'CT', roles: [] },",
    suite: 'src/adapters/loopback-http/data-lifecycle-model-purpose.test.ts',
    expectedFailureTestPattern: 'accepts only each live role consumer purpose',
  },
  {
    name: 'exact model grant ambiguity rejection',
    target: 'apps/core/src/modules/data-lifecycle/data-lifecycle-contract.ts',
    search: 'eligibility.eligible && eligibility.matchedGrants.length === 1',
    replacement: 'eligibility.eligible && eligibility.matchedGrants.length > 0',
    suite: 'src/modules/cognition/cognition-model-permission.test.ts',
    expectedFailureTestPattern: 'rejects overlapping grants and cannot use a Source grant for an unspecified cut',
  },
  {
    name: 'exact model grant creation generation',
    target: 'apps/core/src/modules/data-lifecycle/data-lifecycle-contract.ts',
    search: '? (eligibility.matchedGrants[0] ?? null)',
    replacement: '? ({ ...eligibility.matchedGrants[0]!, generation: eligibility.generation })',
    suite: 'src/modules/context/embedding-query-stage.test.ts',
    expectedFailureTestPattern: 'returns a generation-bound vector only while profile and QUERY grant remain exact',
  },
  {
    name: 'vector restore discard',
    target: 'apps/core/src/adapters/sqlite/backup-restore-support.ts',
    search: "  db.run('DELETE FROM app_cognition_vector_generations');",
    replacement: "  db.run('DELETE FROM app_cognition_vector_generations WHERE 0');",
    suite: 'src/composition/backup-restore.test.ts',
    expectedFailureTestPattern: 'keeps current authorization, unions tombstones, discards archive work, and switches atomically',
  },
  {
    name: 'retained uninstall model credential ownership',
    target: 'apps/core/src/adapters/sqlite/retained-uninstall-repository.ts',
    search: '.filter((row): row is ModelCredentialRow & { credential_ref: string } => row.credential_ref !== null)',
    replacement: '.filter((_row): _row is ModelCredentialRow & { credential_ref: string } => false)',
    suite: 'src/adapters/sqlite/retained-uninstall-repository.test.ts',
    expectedFailureTestPattern: 'revokes every model and active binding and enqueues each owned credential atomically',
  },
  {
    name: 'global search context watermark final fence',
    target: 'apps/core/src/support/read-models/global-discovery-read-model.ts',
    search: 'owner.context_watermark !== selection.contextWatermark',
    replacement: 'false',
    suite: 'src/support/read-models/global-discovery-read-model.test.ts',
    expectedFailureTestPattern: 'drops relation-ranked cognition results when the Context owner watermark drifts',
  },
  {
    name: 'global search deletion watermark final fence',
    target: 'apps/core/src/support/read-models/global-discovery-read-model.ts',
    search: 'deletionGeneration !== selection.retrievalTrace.deletionGeneration',
    replacement: 'false',
    suite: 'src/support/read-models/global-discovery-read-model.test.ts',
    expectedFailureTestPattern: 'drops cognition results when the global deletion watermark drifts',
  },
  {
    name: 'live search retrieval trace cannot claim historical snapshot',
    target: 'apps/core/src/adapters/loopback-http/contracts/retrieval-trace.ts',
    search: `export const LiveRetrievalTraceResponseSchema = RetrievalTraceResponseSchema.extend({
  eligibilityDigest: z.string().regex(/^[0-9a-f]{64}$/),`,
    replacement: `export const LiveRetrievalTraceResponseSchema = RetrievalTraceResponseSchema.extend({
  eligibilityDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),`,
    suite: 'src/adapters/loopback-http/global-wire-contract.test.ts',
    expectedFailureTestPattern: 'freezes global search and qualified evidence answer surfaces',
  },
  {
    name: 'reranker score is the order owner',
    target: 'apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts',
    search: 'right.relevance_score - left.relevance_score ||',
    replacement: '0 ||',
    suite: 'src/adapters/remote-model/openai-compatible-reranker-adapter.test.ts',
    expectedFailureTestPattern:
      'derives one deterministic order from scores, not provider array order|^(?:OpenAiCompatibleRerankerAdapter send' +
      's only opaque aliases and accepts one exact response alias set)$',
  },
  {
    name: 'reranker exact response alias set',
    target: 'apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts',
    search: '      returnedAliases.some((alias) => !aliases.has(alias))',
    replacement: '      false',
    suite: 'src/adapters/remote-model/openai-compatible-reranker-adapter.test.ts',
    expectedFailureTestPattern: 'rejects missing, duplicate and foreign response aliases as one invalid result',
  },
  {
    name: 'model capability canonical JSON owner',
    target: 'apps/core/src/application/model-profiles.ts',
    search: '.update(canonicalJson({',
    replacement: '.update(JSON.stringify({',
    suite: 'src/application/model-profiles.test.ts',
    expectedFailureTestPattern: 'walks candidate → verified → active: smoke writes a same-generation receipt, activation CASes exactly one',
  },
  {
    name: 'Codex plugin definition canonical JSON owner',
    target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
    search: ".update(canonicalJson(definition), 'utf8')",
    replacement: ".update(JSON.stringify(definition), 'utf8')",
    suite: 'src/adapters/codex/codex-plugin-probe.test.ts',
    expectedFailureTestPattern: 'keeps the definition digest stable across semantically irrelevant JSON key order',
  },
  {
    name: 'Reranker degradation remains visible in Search UI',
    target: 'apps/control-center/src/app/retrieval-degradation.ts',
    search: 'RERANK_MESSAGES[trace.rerankState]',
    replacement: 'null',
    suite: 'src/app/retrieval-degradation.test.ts',
    expectedFailureTestPattern:
      'explains a disabled Reranker even when vector retrieval succeeded|combines independent vector and Reranker deg' + 'radation without hiding either cause',
    package: '@sapilume/control-center',
  },
  {
    name: 'reranker migration keeps revoked vector proof stale',
    target: 'db/global-migrations/0024_remote_reranker.sql',
    search: "      AND grant.use_kind = 'MODEL_PROCESSING' AND grant.state = 'granted'\n  );",
    replacement: "      AND grant.use_kind = 'MODEL_PROCESSING'\n  );",
    suite: 'src/adapters/sqlite/global-schema-reranker-migration.test.ts',
    expectedFailureTestPattern: 'preserves executable profiles, marks historical traces honestly and opens strict Reranker limits',
  },
  {
    name: 'global search final eligibility recheck',
    target: 'apps/core/src/support/read-models/global-discovery-read-model.ts',
    search: 'if (current === null) throw new ContextIndexStale();',
    replacement: 'if (false) throw new ContextIndexStale();',
    suite: 'src/support/read-models/global-discovery-read-model.test.ts',
    expectedFailureTestPattern:
      'drops a cognition result when canonical eligibility drifts after child selection|^(?:global discovery read mod' +
      'el rechecks temporal expiry using the current clock at selection|global discovery read model drops relation-ra' +
      'nked cognition results when the Context owner watermark drifts|global discovery read model drops cognition res' +
      'ults when the global deletion watermark drifts)$',
  },
  {
    name: 'historical retrieval trace honesty',
    target: 'db/global-migrations/0017_hybrid_retrieval_trace.sql',
    search: "       'UNAVAILABLE_HISTORICAL'\nFROM ct_context_packs;",
    replacement: "       'DISABLED_INDEX'\nFROM ct_context_packs;",
    suite: 'src/adapters/sqlite/global-schema-hybrid-retrieval-migration.test.ts',
    expectedFailureTestPattern: 'marks existing frozen packs honestly and requires one content-free trace per new pack',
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
    expectedFailureTestPattern: 'marks historical traces unavailable and constrains every new snapshot fact',
  },
  {
    name: 'historical rerank trace honesty',
    target: 'db/global-migrations/0024_remote_reranker.sql',
    search: "       relation_candidate_count, relation_state, 0, 'UNAVAILABLE_HISTORICAL', NULL",
    replacement: "       relation_candidate_count, relation_state, 0, 'DISABLED_PROFILE', NULL",
    suite: 'src/adapters/sqlite/global-schema-reranker-migration.test.ts',
    expectedFailureTestPattern: 'preserves executable profiles, marks historical traces honestly and opens strict Reranker limits',
  },
  {
    name: 'consolidation post-egress grant generation fence',
    target: 'apps/core/src/modules/data-lifecycle/model-input-permission.ts',
    search: 'grant.generation === permission.permissionGeneration',
    replacement: 'true',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern:
      'commits zero business facts when the frozen .*grant drifts after model I/O|does not retry model egress after t' + 'he frozen grant changes',
  },
  {
    name: 'consolidation final current-head fence',
    target: 'apps/core/src/modules/cognition/cognition-consolidation-worker.ts',
    search: "heads.every((head) => head.isCurrentHead && head.lifecycle === 'ACTIVE' && !head.deleted)",
    replacement: "heads.every((head) => true && head.lifecycle === 'ACTIVE' && !head.deleted)",
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern:
      'commits zero business facts when the frozen head cut drifts after model I/O|stales a prepared cut wh' +
      'ose head moves before any model request leaves Core',
  },
  {
    name: 'consolidation final evidence eligibility fence',
    target: 'apps/core/src/modules/cognition/cognition-consolidation-worker.ts',
    search: '    return spans.length === refs.length && spans.every((span) => span.eligibleForCognition);',
    replacement: '    return spans.length === refs.length;',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern: 'commits zero business facts when the frozen evidence cut drifts after model I/O',
  },
  {
    name: 'consolidation final deletion-generation fence',
    target: 'apps/core/src/modules/cognition/cognition-consolidation-worker.ts',
    search: '    if (this.provenance.barrierTripped(refs, generation)) {',
    replacement: '    if (false) {',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern: 'commits zero business facts when the frozen deletion barrier drifts after model I/O',
  },
  {
    name: 'consolidation allowed-influence cut',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: '        cut === null ? values : values.filter((value) => cut.allowedInfluence.includes(value)),',
    replacement: '        values,',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern:
      'routes PROPOSE through Proposal/Admission and preserves influence intersection plus DENY union|^(?:P2-03B Cogn' +
      'ition consolidation owner freezes a bounded cut and records a strict zero-candidate NO_CHANGE through the owne' +
      'r lane)$',
  },
  {
    name: 'consolidation dynamic deny union',
    target: 'apps/core/src/modules/cognition/cognition-consolidation-worker.ts',
    search: '...this.dependencies.repository.currentConsolidationDeniedAgentIds(cut.inputRevisionIds)',
    replacement: '...[]',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern:
      'routes PROPOSE through Proposal/Admission and preserves influence intersection plus DENY union|stale' +
      's the whole cut when the post-model DENY union grows beyond its bound',
  },
  {
    name: 'consolidation persisted deny bound',
    target: 'db/global-migrations/0019_cognition_consolidation_operation.sql',
    search: '    AND json_array_length(denied_agent_ids_json) <= 64',
    replacement: '    AND json_array_length(denied_agent_ids_json) <= 640',
    suite: 'src/adapters/sqlite/global-schema-consolidation-migration.test.ts',
    expectedFailureTestPattern: 'backfills the active call-purpose names and enforces an immutable bounded cut',
  },
  {
    name: 'consolidation immutable cut',
    target: 'db/global-migrations/0019_cognition_consolidation_operation.sql',
    search: 'BEFORE UPDATE ON cg_consolidation_cuts',
    replacement: 'BEFORE UPDATE OF cut_id ON cg_consolidation_cuts',
    suite: 'src/adapters/sqlite/global-schema-consolidation-migration.test.ts',
    expectedFailureTestPattern: 'backfills the active call-purpose names and enforces an immutable bounded cut',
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
    expectedFailureTestPattern: 'rejects a Cognition revision disguised as a Source revision at the owner boundary',
  },
  {
    name: 'consolidation provider strict judgment schema',
    target: 'apps/core/src/adapters/cognition-model/model-output-schema.ts',
    search: "    required.push('consolidationJudgment');",
    replacement: '    void required;',
    suite: 'src/adapters/cognition-model/model-output-schema.test.ts',
    expectedFailureTestPattern: 'requires only the strict judgment for a consolidation request',
  },
  {
    name: 'semantic relation mixed SAME boundary',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: '(sameCount > 0 && sameCount !== interpretation.relations.length) ||',
    replacement: 'false ||',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern: 'rejects mixed SAME and non-SAME judgments at the owner boundary with zero interpretation writes',
  },
  {
    name: 'multi-head merge consolidation-only boundary',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: '(sameCount > 1 && !consolidating)',
    replacement: 'false',
    suite: 'src/adapters/sqlite/global-cognition-owner.test.ts',
    expectedFailureTestPattern: 'rejects a multi-head SAME set outside the consolidation operation kind',
  },
  {
    name: 'overlapping multi-head merge groups',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: '(relation) => claimedMergeParents.has(relation.revisionId)',
    replacement: '() => false',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern: 'rejects overlapping merge groups before any interpretation or lineage write',
  },
  {
    name: 'semantic relation judgment duplicate identity',
    target: 'db/global-migrations/0020_semantic_relation_multi_head_merge.sql',
    search: "GROUP BY json_extract(value, '$.revisionId') HAVING COUNT(*) > 1",
    replacement: "GROUP BY json_extract(value, '$.revisionId') HAVING COUNT(*) > 8",
    suite: 'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
    expectedFailureTestPattern: 'rejects malformed and duplicate active judgment references at the database boundary',
  },
  {
    name: 'semantic relation judgment required kind',
    target: 'db/global-migrations/0020_semantic_relation_multi_head_merge.sql',
    search: "COALESCE(json_extract(judgment.value, '$.kind'), '') NOT IN (",
    replacement: "json_extract(judgment.value, '$.kind') NOT IN (",
    suite: 'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
    expectedFailureTestPattern: 'rejects malformed and duplicate active judgment references at the database boundary',
  },
  {
    name: 'retired singular relation insert path',
    target: 'db/global-migrations/0020_semantic_relation_multi_head_merge.sql',
    search: "THEN RAISE(ABORT, 'historical relation metadata is read-only') END;",
    replacement: 'THEN NULL END;',
    suite: 'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
    expectedFailureTestPattern:
      'rejects malformed and duplicate active judgment references at the database boundary|^(?:migration 0020 semanti' +
      'c relation and multi-head merge contract preserves valid singular judgments while replacing the one-candidate ' +
      'interpretation owner)$',
  },
  {
    name: 'historical singular relation immutability',
    target: 'db/global-migrations/0020_semantic_relation_multi_head_merge.sql',
    search: `BEFORE UPDATE OF historical_relation_kind, historical_relation_revision_id,
  historical_relation_confidence, historical_relation_explanation ON cg_interpretations`,
    replacement: 'BEFORE UPDATE OF historical_relation_kind ON cg_interpretations',
    suite: 'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
    expectedFailureTestPattern: 'preserves valid singular judgments while replacing the one-candidate interpretation owner',
  },
  {
    name: 'multiple relation candidates per interpretation',
    target: 'db/global-migrations/0020_semantic_relation_multi_head_merge.sql',
    search: 'UNIQUE (interpretation_id, to_revision_id, relation_type)',
    replacement: 'UNIQUE (interpretation_id)',
    suite: 'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
    expectedFailureTestPattern: 'preserves valid singular judgments while replacing the one-candidate interpretation owner',
  },
  {
    name: 'multi-head lineage includes every parent',
    target: 'apps/core/src/adapters/sqlite/cognition-semantic-merge-store.ts',
    search: "SELECT ?, json_extract(value, '$.revisionId'), 'MERGES', ? FROM json_each(?)",
    replacement: "SELECT ?, json_extract(value, '$.revisionId'), 'REVISES', ? FROM json_each(?)",
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern: 'atomically merges every named current head through existing lineage and admission owners',
  },
  {
    name: 'multi-head active count convergence',
    target: 'apps/core/src/adapters/sqlite/cognition-repository.ts',
    search: '    this.advanceActiveHeadCount(-(parents.length - 1));',
    replacement: '    void parents;',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern: 'atomically merges every named current head through existing lineage and admission owners',
  },
  {
    name: 'multiple admitted semantic relation writes',
    target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
    search: 'for (const candidate of decision.relationCandidates.filter((entry) => entry.admitted)) {',
    replacement: 'for (const candidate of decision.relationCandidates.slice(0, 1).filter((entry) => entry.admitted)) {',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern: 'admits multiple non-SAME semantic relations from one interpretation without a second owner',
  },
  {
    name: 'quality finding resolution from owner truth',
    target: 'apps/core/src/adapters/sqlite/cognition-quality-store.ts',
    search: "WHERE finding.status = 'OPEN' AND finding.finding_key > ? AND NOT EXISTS (",
    replacement: 'WHERE 0 AND finding.finding_key > ? AND NOT EXISTS (',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    expectedFailureTestPattern:
      'versions every typed finding, schedules future attention, and rebuilds consumers|resolves a coverage' +
      ' gap only with a same-channel covering segment at the exact boundary|opens and resolves a consolidat' +
      'ion failure after only real operation transitions change',
  },
  {
    name: 'future quality attention visibility',
    target: 'apps/core/src/support/needs-attention.ts',
    search: "WHERE issue.state = 'open' AND issue.active_from_ms <= ? AND issue.updated_at_ms <= ?",
    replacement: "WHERE issue.state = 'open' AND issue.active_from_ms >= ? AND issue.updated_at_ms <= ?",
    suite: 'src/support/needs-attention.test.ts',
    expectedFailureTestPattern:
      'preserves a dismissal until authoritative detail changes, then resolves on recovery|returns a stable bounded k' +
      'eyset page with an exact visible total|^(?:NeedsAttention owner-state synchronization counts selected open iss' +
      'ues across the complete projection, not one page|NeedsAttention owner-state synchronization bounds user-facing' +
      ' summaries without hiding authoritative changes|NeedsAttention owner-state synchronization returns a typed qua' +
      'lity target instead of exposing its projection fingerprint)$',
  },
  {
    name: 'NeedsAttention default page bound',
    target: 'apps/core/src/support/needs-attention.ts',
    search: 'const limit = input.limit ?? NEEDS_ATTENTION_PAGE_LIMIT;',
    replacement: 'const limit = input.limit ?? 45;',
    suite: 'src/support/needs-attention.test.ts',
    expectedFailureTestPattern: 'returns a stable bounded keyset page with an exact visible total',
  },
  {
    name: 'NeedsAttention detail response bound',
    target: 'apps/core/src/support/needs-attention.ts',
    search: 'const NEEDS_ATTENTION_DETAIL_MAX_BYTES = 1_536;',
    replacement: 'const NEEDS_ATTENTION_DETAIL_MAX_BYTES = 15_360;',
    suite: 'src/support/needs-attention.test.ts',
    expectedFailureTestPattern: 'bounds user-facing summaries without hiding authoritative changes',
  },
  {
    name: 'NeedsAttention HTTP cursor propagation',
    target: 'apps/core/src/adapters/loopback-http/system-routes.ts',
    search: 'parsed.data.cursor === undefined ? {} : { cursor: parsed.data.cursor }',
    replacement: '{}',
    suite: 'src/adapters/loopback-http/server-security.test.ts',
    expectedFailureTestPattern: 'requires exact Origin, session and CSRF and rejects legacy Project fields at the HTTP seam',
  },
  {
    name: 'NeedsAttention visible keyset index',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: 'ON app_needs_attention (state, updated_at_ms DESC, issue_id DESC);',
    replacement: 'ON app_needs_attention (state, active_from_ms, updated_at_ms DESC, issue_id DESC);',
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
    expectedFailureTestPattern: 'installs stable keyset identities and indexed node-local MOC reads',
  },
  {
    name: 'quality conflict sparse-scan index',
    target: 'db/global-migrations/0031_portable_restore.sql',
    search: "WHERE lifecycle_state = 'ACTIVE' AND relation_type = 'CONTRADICTS';",
    replacement: "WHERE lifecycle_state = 'ACTIVE' AND relation_type = 'SUPPORTS';",
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
    expectedFailureTestPattern: 'installs stable keyset identities and indexed node-local MOC reads',
  },
  {
    name: 'unchanged quality sweep watermark shortcut',
    target: 'apps/core/src/adapters/sqlite/cognition-quality-store.ts',
    search: 'state.last_cognition_watermark === watermarks.cognition',
    replacement: 'false',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    expectedFailureTestPattern: 'versions every typed finding, schedules future attention, and rebuilds consumers',
  },
  {
    name: 'scheduled Hive receipt promotion',
    target: 'apps/core/src/support/read-models/read-model-store.ts',
    search: "for (const space of ['hive', 'garden'] as const)",
    replacement: "for (const space of ['garden'] as const)",
    suite: 'src/support/read-models/global-read-models.test.ts',
    expectedFailureTestPattern: 'promotes a due Hive freshness receipt without making future work current early',
  },
  {
    name: 'Hive quality summary consumer',
    target: 'apps/core/src/support/read-models/cognition-hive-read-model.ts',
    search: 'ON quality.cognition_id = cognition.cognition_id',
    replacement: 'ON 1 = 0',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    expectedFailureTestPattern: 'versions every typed finding, schedules future attention, and rebuilds consumers',
  },
  {
    name: 'future Hive receipt does not suppress current quality refresh',
    target: 'apps/core/src/adapters/sqlite/cognition-quality-store.ts',
    search: "WHERE receipt.status IN ('pending', 'scheduled') AND receipt.due_at_ms <= ?`",
    replacement: "WHERE receipt.status IN ('pending', 'scheduled') AND ? >= 0`",
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    expectedFailureTestPattern: 'versions every typed finding, schedules future attention, and rebuilds consumers',
  },
  {
    name: 'quality current head advance',
    target: 'apps/core/src/adapters/sqlite/cognition-quality-current-index.ts',
    search: 'ON CONFLICT(finding_key) DO UPDATE SET finding_version=excluded.finding_version',
    replacement: 'ON CONFLICT(finding_key) DO NOTHING',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    expectedFailureTestPattern:
      'versions every typed finding, schedules future attention, and rebuilds consumers|opens and resolves ' +
      'a consolidation failure after only real operation transitions change|resolves a coverage gap only wi' +
      'th a same-channel covering segment at the exact boundary',
  },
  {
    name: 'quality current membership immutable fact match',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: 'AND finding.status = NEW.status',
    replacement: 'AND 1 = 1',
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
    expectedFailureTestPattern: 'backfills organization as content-free work and installs immutable quality facts',
  },
  {
    name: 'quality cognition summary membership match',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: 'expected.open_finding_count=NEW.open_finding_count',
    replacement: '1 = 1',
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
    expectedFailureTestPattern: 'backfills organization as content-free work and installs immutable quality facts',
  },
  {
    name: 'MOC topic projection receipt',
    target: 'apps/core/src/adapters/sqlite/cognition-organization-store.ts',
    search: "ownerKind: 'MOC_TOPIC',",
    replacement: "ownerKind: 'COGNITION',",
    suite: 'src/adapters/sqlite/global-cognition-organization.test.ts',
    expectedFailureTestPattern:
      'projects Topic and Collection changes incrementally into a deletable MOC|^(?:global Cognition organization rol' +
      'ls back an organization mutation when its durable MOC receipt cannot commit)$',
  },
  {
    name: 'quality finding immutability',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: 'BEFORE UPDATE ON cg_quality_finding_versions',
    replacement: 'BEFORE DELETE ON cg_quality_finding_versions',
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
    expectedFailureTestPattern: 'backfills organization as content-free work and installs immutable quality facts',
  },
  {
    name: 'Hive active quality freshness',
    target: 'apps/core/src/modules/cognition/cognition-quality-contract.ts',
    search: 'summary.firstActiveFromMs <= evaluatedAtMs',
    replacement: 'summary.firstActiveFromMs < evaluatedAtMs',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    expectedFailureTestPattern: 'versions every typed finding, schedules future attention, and rebuilds consumers',
  },
  {
    name: 'MOC late detail invalidation',
    target: 'apps/control-center/src/features/cognition-hive/CognitionMocPanel.tsx',
    search: `  const loadDetail = async (node: MocNode, nextMembershipCursor: string | null, nextRelationCursor: string | null) => {
    request.current?.abort();`,
    replacement: `  const loadDetail = async (node: MocNode, nextMembershipCursor: string | null, nextRelationCursor: string | null) => {`,
    package: '@sapilume/control-center',
    suite: 'src/features/cognition-hive/CognitionMocPanel.test.tsx',
    expectedFailureTestPattern: 'lets one request owner reject late details after selection and revision changes',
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
    expectedFailureTestPattern:
      'keeps MOC membership pages snapshot-bounded, cursor-bound and current-only|projects Topic and Collection chang' +
      'es incrementally into a deletable MOC',
  },
  {
    name: 'quality immutable cognition membership binding',
    target: 'db/global-migrations/0021_cognition_quality_moc.sql',
    search: 'AND membership.cognition_id = NEW.cognition_id',
    replacement: 'AND 1 = 1',
    suite: 'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
    expectedFailureTestPattern: 'backfills organization as content-free work and installs immutable quality facts',
  },
  {
    name: 'NeedsAttention exact projected quality version',
    target: 'apps/core/src/support/needs-attention.ts',
    search: 'AND finding.finding_version=issue.quality_finding_version',
    replacement: 'AND finding.finding_version=(SELECT finding_version FROM cg_quality_finding_heads WHERE finding_key=issue.object_key)',
    suite: 'src/support/needs-attention.test.ts',
    expectedFailureTestPattern: 'returns a typed quality target instead of exposing its projection fingerprint',
  },
  {
    name: 'model receipt operation round uniqueness',
    target: 'db/global-migrations/0022_cognition_model_receipt_binding.sql',
    search: 'CREATE UNIQUE INDEX cg_model_calls_operation_round',
    replacement: 'CREATE INDEX cg_model_calls_operation_round',
    suite: 'src/adapters/sqlite/global-schema-model-receipt-binding-migration.test.ts',
    expectedFailureTestPattern: 'binds every new model receipt and interpretation to one exact operation round',
  },
  {
    name: 'interpretation exact model receipt binding',
    target: 'db/global-migrations/0022_cognition_model_receipt_binding.sql',
    search: '      AND call.operation_id = NEW.operation_id\n      AND call.round_no = NEW.round_no',
    replacement: '      AND 1 = 1\n      AND call.round_no = NEW.round_no',
    suite: 'src/adapters/sqlite/global-schema-model-receipt-binding-migration.test.ts',
    expectedFailureTestPattern: 'binds every new model receipt and interpretation to one exact operation round',
  },
  {
    name: 'successful model output exact call selection',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search: '           WHERE operation_id = ? AND model_call_id = ?',
    replacement: '           WHERE operation_id = ? OR model_call_id = ?',
    suite: 'src/adapters/sqlite/global-schema-model-receipt-binding-migration.test.ts',
    expectedFailureTestPattern: 'binds every new model receipt and interpretation to one exact operation round',
  },
  {
    name: 'apply crash reuses successful model receipt',
    target: 'apps/core/src/modules/cognition/cognition-model-call-record.ts',
    search: '  if (repository.successfulModelOutput(operationId) === null) return false;',
    replacement: '  return false;',
    suite: 'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
    expectedFailureTestPattern: 'reuses the exact successful model receipt after an apply crash and restart',
  },
  {
    name: 'durable runner foreign owner rejection',
    target: 'apps/core/src/support/durable-work/durable-work-runner.ts',
    search: '        claim.ownerId !== participant.participantId ||',
    replacement: "        typeof claim.ownerId !== 'string' ||",
    suite: 'src/support/durable-work/durable-work-runner.test.ts',
    expectedFailureTestPattern: 'rejects a claim whose declared owner is foreign before executing it',
  },
  {
    name: 'read model foreign owner rejection',
    target: 'apps/core/src/support/read-models/read-model-maintenance.ts',
    search: '      claim.ownerId !== this.participantId ||',
    replacement: '      false ||',
    suite: 'src/support/read-models/global-read-models.test.ts',
    expectedFailureTestPattern: 'rejects a foreign-owner claim at the ReadModel maintenance boundary',
  },
  {
    name: 'session command invalidates older refresh',
    target: 'apps/control-center/src/session/SessionProvider.tsx',
    search: `  const replaceUserControl = useCallback((next: UserControlState) => {
    if (committedIdentity.current !== identity) return;
    sessionEpoch.current += 1;`,
    replacement: `  const replaceUserControl = useCallback((next: UserControlState) => {
    if (committedIdentity.current !== identity) return;`,
    package: '@sapilume/control-center',
    suite: 'src/session/SessionProvider.test.tsx',
    expectedFailureTestPattern:
      'does not let a refresh started before a command overwrite the command result|^(?:SessionProvider attention and' +
      ' revalidation owner starts a new same-cursor request after an epoch change and keeps it owned after the old re' +
      'quest settles)$',
  },
  {
    name: 'session load-more deduplication is scoped to the current epoch',
    target: 'apps/control-center/src/session/SessionProvider.tsx',
    search: 'attentionRequest.current?.cursor === cursor && attentionRequest.current.epoch === epoch',
    replacement: 'attentionRequest.current?.cursor === cursor',
    package: '@sapilume/control-center',
    suite: 'src/session/SessionProvider.test.tsx',
    testNamePattern: 'starts a new same-cursor request after an epoch change',
  },
  {
    name: 'session stale load-more success reports that it was discarded',
    target: 'apps/control-center/src/session/SessionProvider.tsx',
    search: '        if (sessionEpoch.current !== epoch) return false;',
    replacement: '        void epoch;',
    package: '@sapilume/control-center',
    suite: 'src/session/SessionProvider.test.tsx',
    testNamePattern: 'starts a new same-cursor request after an epoch change',
  },
  {
    name: 'session same-epoch callers share the handled invalid-cursor outcome',
    target: 'apps/control-center/src/session/SessionProvider.tsx',
    search: `          await refresh();
          return false;`,
    replacement: '          throw error;',
    package: '@sapilume/control-center',
    suite: 'src/session/SessionProvider.test.tsx',
    testNamePattern: 'shares the handled invalid-cursor result across same-epoch callers',
  },
  {
    name: 'failed diagnostics recheck preserves the last confirmed receipt',
    target: 'apps/control-center/src/pages/SystemPage.tsx',
    search: '      setCheckReceipt(receipt);',
    replacement: '      setCheckReceipt(null);',
    package: '@sapilume/control-center',
    suite: 'src/pages/SystemPage.test.tsx',
    expectedFailureTestPattern:
      'retains the last Core-confirmed receipt when a later recheck fails|^(?:SystemPage diagnostics receipt owner ex' +
      'plains each diagnostic outcome and its next action while keeping technical codes available|SystemPage diagnost' +
      'ics receipt owner gives the same diagnostic recovery steps in Chinese)$',
  },
  {
    name: 'canonical JSON code-unit key order',
    target: 'apps/core/src/support/canonical-json.ts',
    search: '      if (!formatted) keys?.sort();',
    replacement: '      if (!formatted) keys?.sort((left, right) => left.localeCompare(right));',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    expectedFailureTestPattern: 'uses UTF-16 code-unit canonical JSON and rejects unsupported values',
  },
];

runP2AdverseMutationGate([...inlineMutations, ...mutationGroups.flat()]);
