export const mutations = [
  {
    name: 'CR01 stale delivery preserves canonical revision qualifiers',
    compiled: true,
    target: 'apps/core/src/modules/context/context.ts',
    search: '        selectionResult.evidenceList,',
    replacement:
      "        answer.kind === 'EVIDENCE_LIST_ONLY' && answer.reasonCode === 'OWNER_STALE' ? selectionResult.items.map((item) => item.statement).join('\\n') : selectionResult.evidenceList,",
    suite: 'src/adapters/loopback-http/context-stale-worker.test.ts',
    testNamePattern: 'consistent through replay',
  },
  {
    name: 'CR01 stale qualification switches the frozen output',
    target: 'apps/core/src/modules/context/context.ts',
    search: '          : { ...candidate, ...candidate.evidenceOnlyFallback };',
    replacement: '          : candidate;',
    suite: 'src/modules/context/context-stale-answer.test.ts',
    testNamePattern: 'actual 2200-byte Agent delivery',
  },
  {
    name: 'CR01 ordinary fallback uses its original full budget selection',
    target: 'apps/core/src/modules/context/context.ts',
    search: 'ordinaryFallback: alternativeFor(ordinarySelection, false)',
    replacement: 'ordinaryFallback: alternativeFor(selected, false)',
    suite: 'src/modules/context/context-stale-answer.test.ts',
    testNamePattern: 'matching P5 selection',
  },
  {
    name: 'CR01 P5 range starts after the selected canonical prefix',
    target: 'apps/core/src/modules/context/context.ts',
    search: 'blockStart: hasBlock ? rendered.content.length : null,',
    replacement: 'blockStart: hasBlock ? 0 : null,',
    suite: 'src/modules/context/context-stale-answer.test.ts',
    testNamePattern: 'matching P5 selection',
  },
  {
    name: 'CR01 fallback cannot fabricate QA usage for newly selected items',
    target: 'apps/core/src/modules/context/context.ts',
    search: 'usedForQa: includedCandidates.some(({ revision }) => revision.revisionId === ref.revisionId),',
    replacement: 'usedForQa: isSelected,',
    suite: 'src/modules/context/context-stale-answer.test.ts',
    testNamePattern: 'matching P5 selection',
  },
  {
    name: 'CR01 restored canonical lines retain actual delivery flags',
    target: 'apps/core/src/modules/context/context.ts',
    search: 'renderedLine: isSelected && (!content.protectedOnly || protectedCandidate),',
    replacement: 'renderedLine: false,',
    suite: 'src/modules/context/context-stale-answer.test.ts',
    testNamePattern: 'restores whole optional lines',
  },
  {
    name: 'CR01 renderer generation invalidates legacy frozen replay',
    target: 'apps/core/src/modules/context/context-contract.ts',
    search: "export const CONTEXT_RENDERER_VERSION = 'global-context-v6';",
    replacement: "export const CONTEXT_RENDERER_VERSION = 'global-context-v5';",
    suite: 'src/modules/context/context-stale-answer.test.ts',
    testNamePattern: 'expires legacy renderer replay',
  },
  {
    name: 'CT01 Workshop budget uses actual UTF-8 bytes',
    compiled: true,
    target: 'apps/core/src/adapters/sqlite/context-repository-explanation.ts',
    search: "Buffer.byteLength(pack.rendered_content, 'utf8') > frame.data.outputBudgetChars",
    replacement: 'pack.rendered_content.length > frame.data.outputBudgetChars',
    suite: 'src/adapters/loopback-http/context-workshop-explanation.test.ts',
    testNamePattern: 'rejects damaged Workshop frames',
  },
  {
    name: 'CT01 Workshop explanation uses its frozen consumer shape',
    compiled: true,
    target: 'apps/core/src/adapters/sqlite/context-repository-explanation.ts',
    search: "      if (consumer.consumerKind === 'WORKSHOP_ANALYSIS') {",
    replacement: "      if (consumer.consumerKind === 'WORKSHOP_ANALYSIS' && frameRow.metadata_json.length === 0) {",
    suite: 'src/adapters/loopback-http/context-workshop-explanation.test.ts',
    testNamePattern: 'explains the actual successful Workshop Action',
  },
  {
    name: 'CT01 frame consumer matches its persisted pack',
    compiled: true,
    target: 'apps/core/src/adapters/sqlite/context-repository-explanation.ts',
    search: '      if (frameRow.consumer_kind !== consumer.consumerKind) throw new ContextStateCorrupt();',
    replacement: '',
    suite: 'src/adapters/loopback-http/context-workshop-explanation.test.ts',
    testNamePattern: 'rejects damaged Workshop frames',
  },
  {
    name: 'CT01 Workshop explanation preserves command identity',
    compiled: true,
    target: 'apps/core/src/adapters/sqlite/context-repository-explanation.ts',
    search: '          binding.data.commandId !== consumer.commandId ||',
    replacement: '',
    suite: 'src/adapters/loopback-http/context-workshop-explanation.test.ts',
    testNamePattern: 'rejects damaged Workshop frames',
  },
  {
    name: 'CT01 Workshop explanation checks its frozen Context watermark',
    compiled: true,
    target: 'apps/core/src/adapters/sqlite/context-repository-explanation.ts',
    search: '          frame.data.contextWatermark !== pack.trace_context_watermark ||',
    replacement: '',
    suite: 'src/adapters/loopback-http/context-workshop-explanation.test.ts',
    testNamePattern: 'rejects damaged Workshop frames',
  },
  {
    name: 'CT01 Workshop explanation cannot invent delivery facts',
    compiled: true,
    target: 'apps/core/src/adapters/sqlite/context-repository-explanation.ts',
    search: 'delivery: row.cognitive_revision_id === null || frameRow === undefined ? null : (frameDelivery.get(row.cognitive_revision_id) ?? null),',
    replacement:
      "delivery: consumer.consumerKind === 'WORKSHOP_ANALYSIS' ? { renderedLine: false, usedForQa: false } : " +
      'row.cognitive_revision_id === null || frameRow === undefined ? null : (frameDelivery.get(row.cognitive_revision_id) ?? null),',
    suite: 'src/adapters/loopback-http/context-workshop-explanation.test.ts',
    testNamePattern: 'preserves distinct delivery facts',
  },
  {
    name: 'CT01 Agent explanation retains exact selected coverage',
    compiled: true,
    target: 'apps/core/src/adapters/sqlite/context-repository-explanation.ts',
    search:
      '        if (frameDelivery.size !== items.size || [...items.keys()].some((revisionId) => !frameDelivery.has(revisionId))) throw new ContextStateCorrupt();',
    replacement: '',
    suite: 'src/adapters/loopback-http/context-workshop-explanation.test.ts',
    testNamePattern: 'preserves distinct delivery facts',
  },
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Context Windows exit callback retains replacement startup failure',
          target: 'apps/core/src/modules/context/context-worker-pool.ts',
          search: '      this.replenishmentFailures.push(error);',
          replacement: '',
          suite: 'src/modules/context/context-worker-pool-retirement.test.ts',
          testNamePattern: 'owns a replacement fork failure from an exit callback',
        },
        {
          name: 'Context Windows ownership survives exit until close',
          target: 'apps/core/src/modules/context/context-worker-pool.ts',
          search: "    if (process.platform === 'win32') slot.retiring = true;",
          replacement: "    if (process.platform === 'win32') { slot.retiring = true; this.slots.delete(slot); }",
          suite: 'src/modules/context/context-worker-pool-retirement.test.ts',
          testNamePattern: 'waits for close even when exit already released service capacity',
        },
        {
          name: 'Context Windows retirement awaits actual close',
          target: 'apps/core/src/modules/context/context-worker-pool.ts',
          search: '          slot.closed,',
          replacement: '          Promise.resolve(),',
          suite: 'src/modules/context/context-worker-pool-retirement.test.ts',
          testNamePattern: 'keeps database replacement unsafe when the actual pool cannot confirm close',
        },
        {
          name: 'Context Windows replacement keeps a bounded retired generation',
          target: 'apps/core/src/modules/context/context-worker-pool.ts',
          search: "return process.platform !== 'win32' || this.slots.size < this.maxSize * 2;",
          replacement: 'return true;',
          suite: 'src/modules/context/context-worker-pool-retirement.test.ts',
          testNamePattern: 'bounds replacements after repeated',
        },
        {
          name: 'Context Windows retirement preserves termination failures on timeout',
          target: 'apps/core/src/modules/context/context-worker-pool.ts',
          search: "throw new AggregateError([error, ...slot.terminationFailures], 'CONTEXT_WORKER_TERMINATION_FAILED');",
          replacement: "throw new AggregateError([error], 'CONTEXT_WORKER_TERMINATION_FAILED');",
          suite: 'src/modules/context/context-worker-pool-retirement.test.ts',
          testNamePattern: 'bounds missing close and preserves every kill failure across repeated close',
        },
        {
          name: 'Windows startup retirement receives the partially constructed stack',
          target: 'apps/core/src/composition/root.ts',
          search: 'error instanceof CoreStackStartupFailure ? error.coreStack : builtStack',
          replacement: 'builtStack',
          suite: 'src/composition/root.test.ts',
          testNamePattern: 'retires the constructed stack after retrieval worker startup throws',
        },
      ]
    : []),
  {
    name: 'Context packaging exact SourceEvidence purpose',
    target: 'apps/core/src/modules/cognition/cognition-context-read-facade.ts',
    search: "return this.readCurrentEvidence(revisionIds, 'CONTEXT_PACKAGING');",
    replacement: "return this.readCurrentEvidence(revisionIds, 'CONTEXT_ELIGIBILITY');",
    suite: 'src/modules/context/context-evidence-packager.test.ts',
    expectedFailureTestPattern:
      'packages canonical Cognition links through byte-verified SourceEvidence reads|submits one complete f' +
      'rozen evidence cut to the SourceEvidence batch owner',
  },
  {
    name: 'Context packaging readable span eligibility',
    target: 'apps/core/src/modules/context/context-evidence-packager.ts',
    search: 'span?.sourceRevisionId !== link.sourceRevisionId || !span.eligibleForContext',
    replacement: 'span?.sourceRevisionId !== link.sourceRevisionId || false',
    suite: 'src/modules/context/context-evidence-packager.test.ts',
    expectedFailureTestPattern: 'fails the whole child stage on deleted content',
  },
  {
    name: 'Context packaging exact SourceRevision pairing',
    target: 'apps/core/src/modules/context/context-evidence-packager.ts',
    search: 'span?.sourceRevisionId !== link.sourceRevisionId || !span.eligibleForContext',
    replacement: 'false || !span?.eligibleForContext',
    suite: 'src/modules/context/context-evidence-packager.test.ts',
    expectedFailureTestPattern: 'fails the whole child stage on source revision drift',
  },
  {
    name: 'Context owner cannot bypass exact evidence packaging',
    target: 'apps/core/src/modules/context/context.ts',
    search: 'this.dependencies.evidencePackager.package(candidateRefs)',
    replacement: 'this.dependencies.evidencePackager.package([])',
    suite: 'src/modules/context/global-context.test.ts',
    expectedFailureTestPattern:
      'filters temporal and influence facts once and freezes content-safe explanations|repackages exact evidence insi' +
      'de the commit transaction and rejects head drift|persists cited answers and downgrades a stale qualification b' +
      'efore freezing the pack|^(?:global Context owner does not read the delivery policy for an ineligible ordinary ' +
      'Context request|global Context owner uses the same bounded Pack for an explicit choice and excludes the standa' +
      'rd from ordinary lines|global Context owner commits the ordinary Pack when the P5 setting changes after prepar' +
      'e|global Context owner excludes a rejected standard and drops an already prepared decision block when rejectio' +
      'n arrives before commit|global Context owner keeps ordinary Context when the P5 work reaches its soft deadline' +
      '|global Context owner omits only the judgment lane when its P5 index is unavailable|global Context owner commi' +
      'ts ordinary Context when the shared intervention budget denies P5|global Context owner never leaks a structure' +
      'd UserDecision through the ordinary protected line|global Context owner keeps a selected directive when an ans' +
      'wer fits alone but not alongside its protected line|global Context owner rechecks an unselected frame candidat' +
      'e before committing a one-item Pack|global Context owner rejects a per-item deny and an organization watermark' +
      ' change during final recheck|global Context owner rejects a revision that expires after selection but before t' +
      'he commit transaction|global Context owner keeps historical Cognition revisions and invalidates an active toke' +
      'n on withdrawal|global Context owner rolls back a failed run write and invalidates the frozen pack by normaliz' +
      'ed Source identity)$',
  },
  {
    name: 'global Search cannot bypass exact evidence packaging',
    target: 'apps/core/src/support/read-models/global-discovery-read-model.ts',
    search: 'this.evidencePackager.package(selection.candidateRefs)',
    replacement: 'this.evidencePackager.package([])',
    suite: 'src/support/read-models/global-discovery-read-model.test.ts',
    expectedFailureTestPattern:
      'feeds exact packaged evidence to the shared answer stage and returns its cited answer|downgrades a cited answe' +
      'r when its final qualification or permission snapshot is stale|delegates cognition selection and reads the rea' +
      'l Source and Workshop indexes|drops cognition results when exact SourceEvidence becomes unreadable after selec' +
      'tion|^(?:global discovery read model rechecks temporal expiry using the current clock at valid)$',
  },
  {
    name: 'historical Context evidence availability honesty',
    target: 'db/global-migrations/0025_context_exact_evidence_packaging.sql',
    search: "DEFAULT 'UNAVAILABLE_HISTORICAL'",
    replacement: "DEFAULT 'PACKAGED'",
    suite: 'src/adapters/sqlite/global-schema-context-evidence-migration.test.ts',
    expectedFailureTestPattern: 'keeps historical packs explicit and opens one normalized exact-ref receipt',
  },
  {
    name: 'Context wire packaged evidence nonempty',
    target: 'apps/core/src/adapters/loopback-http/contracts/context.ts',
    search: 'z.array(ContextEvidenceSpanResponseSchema).min(1)',
    replacement: 'z.array(ContextEvidenceSpanResponseSchema)',
    suite: 'src/adapters/loopback-http/global-wire-contract.test.ts',
    expectedFailureTestPattern: 'freezes context explanation and exact evidence qualification surfaces',
  },
  {
    name: 'Context UI exact Source span navigation',
    target: 'apps/control-center/src/features/cognition-hive/ContextEvidenceLinks.tsx',
    search: 'evidenceSpanId: span.evidenceSpanId',
    replacement: 'evidenceSpanId: undefined',
    package: '@sapilume/control-center',
    suite: 'src/features/cognition-hive/ContextEvidenceLinks.test.tsx',
    expectedFailureTestPattern: 'navigates a frozen Context citation to the exact SourceEvidence span',
  },
  {
    name: 'vector head watermark fence',
    target: 'apps/core/src/modules/context/cognition-vector-generation.ts',
    search: '      heads.watermark !== generation.cognitionWatermark ||',
    replacement: '      false ||',
    suite: 'src/modules/context/cognition-vector-generation.test.ts',
    expectedFailureTestPattern: 'keeps the old active generation when a new build drifts before egress',
  },
  {
    name: 'vector exact eligible set',
    target: 'apps/core/src/adapters/sqlite/cognition-vector-store.ts',
    search: 'AND item.revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))',
    replacement: 'AND json_valid(?)',
    suite: 'src/modules/context/cognition-vector-generation.test.ts',
    expectedFailureTestPattern: 'scores only the exact revision relation supplied by the Context owner',
  },
  {
    name: 'vector terminal generation cleanup',
    target: 'apps/core/src/adapters/sqlite/cognition-vector-store.ts',
    search: "`DELETE FROM app_cognition_vector_generations WHERE status IN ('FAILED', 'RETIRED')`",
    replacement: '`DELETE FROM app_cognition_vector_generations WHERE 0`',
    suite: 'src/modules/context/cognition-vector-generation.test.ts',
    expectedFailureTestPattern:
      'bounds terminal generations to the latest failure and clears it on success|replaces the old active only after ' +
      'a second complete generation validates',
  },
  {
    name: 'retrieval influence eligibility',
    target: 'apps/core/src/modules/context/retrieval-eligibility-sql.ts',
    search: `WHEN NOT EXISTS (
      SELECT 1 FROM json_each(revision.allowed_influence_json) WHERE value = 'RETRIEVAL'
    ) THEN 'INFLUENCE_NOT_RETRIEVAL'`,
    replacement: "WHEN 0 THEN 'INFLUENCE_NOT_RETRIEVAL'",
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
    expectedFailureTestPattern:
      'keeps standing directives while filtering DENY, influence and TemporalValidity|applies hard eligibility before' +
      ' the candidate limit|^(?:readonly Context candidate selection resolves an exact revision ref through the same ' +
      'eligibility relation without a text match|readonly Context candidate selection uses the same eligibility owner' +
      ' for local global Search without inventing a delivery grant)$|' +
      'matches the old JSON tuple digest for REJECTED without changing SQLite order$|' +
      'matches complete old responses across (?:1025|4098) rows including empty eligible batches$|' +
      'deduplicates both exact IDs before limit and preserves the corrupt-head eligibility boundary$',
  },
  {
    name: 'retrieval snapshot digest membership',
    target: 'apps/core/src/modules/context/worker/context-worker-selection.ts',
    search: '      hash.update(page.members.slice(1, -1));\n',
    replacement: "      hash.update('');\n",
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
    testNamePattern: 'matches the old JSON tuple digest for SPECIAL_IDS|matches complete old responses across',
    expectedFailureTestPattern: 'matches the old JSON tuple digest for SPECIAL_IDS|matches complete old responses across',
  },
  {
    name: 'retrieval relation final eligible identity',
    target: 'apps/core/src/modules/context/worker/context-worker-selection.ts',
    search: '     FROM bounded JOIN eligible USING (revision_id)\n',
    replacement: '     FROM bounded JOIN eligible ON 1 = 1\n',
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
    expectedFailureTestPattern: 'freezes one eligibility digest and expands only through accepted eligible relations',
  },
  {
    name: 'retrieval accepted relation lifecycle',
    target: 'apps/core/src/modules/context/worker/context-worker-selection.ts',
    search: "         ON relation.from_revision_id = seeds.revision_id AND relation.lifecycle_state = 'ACTIVE'\n",
    replacement: '         ON relation.from_revision_id = seeds.revision_id\n',
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
    expectedFailureTestPattern: 'freezes one eligibility digest and expands only through accepted eligible relations',
  },
  {
    name: 'retrieval deletion generation final fence',
    target: 'apps/core/src/adapters/sqlite/context-repository.ts',
    search: "    if (deletionGeneration !== prepared.retrievalTrace.deletionGeneration) return 'INDEX_STALE';",
    replacement: "    if (false) return 'INDEX_STALE';",
    suite: 'src/modules/context/global-context.test.ts',
    expectedFailureTestPattern: 'binds the eligibility snapshot global deletion watermark through commit',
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
    expectedFailureTestPattern: 'keeps an exact Agent grant valid across unrelated grant-set generations',
  },
  {
    name: 'vector eligible-set capacity classification',
    target: 'apps/core/src/adapters/sqlite/cognition-vector-store.ts',
    search: "throw new CognitionVectorQueryCapacityExceeded('eligible revision set exceeds its byte bound');",
    replacement: "throw new CognitionVectorStoreCorrupt('eligible revision set exceeds its byte bound');",
    suite: 'src/modules/context/cognition-vector-generation.test.ts',
    expectedFailureTestPattern: 'reports the exact eligible-set byte bound as capacity, not owner corruption',
  },
  {
    name: 'embedding query post-egress grant fence',
    target: 'apps/core/src/modules/context/embedding-query-stage.ts',
    search: `if (!this.sameAccess(admission, access.inputPermissions)) {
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
    expectedFailureTestPattern: 'discards a remote result when the exact QUERY grant drifts in flight',
  },
  {
    name: 'reranker pre-egress owner eligibility fence',
    target: 'apps/core/src/modules/context/reranker-stage.ts',
    search: `    const preEgress = await this.recheck(input.recheckEligibility);
    if (preEgress !== 'CURRENT') return this.preserveLocalOrder(input.selection, preEgress);`,
    replacement: `    const preEgress = 'CURRENT' as const;
    void input.recheckEligibility;`,
    suite: 'src/modules/context/reranker-stage.test.ts',
    expectedFailureTestPattern:
      'reorders only the exact local candidate cut under an exact RERANK grant|recomputes the deadline after the pre-egress fence|' +
      'sends zero candidate bytes when the .* pre-egress recheck|sends zero candidate bytes when the owner eligibility cut drifts before egress',
  },
  {
    name: 'reranker post-egress owner eligibility fence',
    target: 'apps/core/src/modules/context/reranker-stage.ts',
    search: `      const postEgress = await this.recheck(input.recheckEligibility);
      if (postEgress !== 'CURRENT') {
        return this.preserveLocalOrder(input.selection, postEgress, candidates.length);
      }`,
    replacement: `      const postEgress = 'CURRENT' as const;`,
    suite: 'src/modules/context/reranker-stage.test.ts',
    expectedFailureTestPattern:
      'reorders only the exact local candidate cut under an exact RERANK grant|discards the remote order when owner e' + 'ligibility drifts in flight',
  },
  {
    name: 'reranker canonical receipt owner',
    target: 'apps/core/src/modules/context/retrieval-rerank-receipt.ts',
    search: '  return canonicalJson(value);',
    replacement: '  return JSON.stringify(value);',
    suite: 'src/modules/context/retrieval-rerank-receipt.test.ts',
    expectedFailureTestPattern: 'uses the shared code-unit canonical key order and round-trips one strict receipt',
  },
  {
    name: 'reranker current candidate eligibility',
    target: 'apps/core/src/modules/context/worker/context-worker-selection.ts',
    search: '      !exactCandidateRefsEligible(db, request, request.recheckedAtMs)',
    replacement: '      false',
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
    expectedFailureTestPattern:
      'rejects the frozen candidate cut when delivery eligibility drifts before remote egress|keeps an exac' +
      't evaluation cut across unrelated owner writes but rejects a changed selected ref|' +
      'rejects the selected cut after HEAD changes$',
  },
  {
    name: 'vector exact grant generation fence',
    target: 'apps/core/src/modules/context/worker/context-vector-query-access.ts',
    search: 'matching[0]!.generation === generation;',
    replacement: '    true;',
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
    expectedFailureTestPattern: 'rejects a vector query whose exact Query grant generation does not match its proof',
  },
  {
    name: 'vector exact grant ambiguity rejection',
    target: 'apps/core/src/modules/context/worker/context-vector-query-access.ts',
    search: '  return matching.length === 1 &&',
    replacement: '  return matching.length > 0 &&',
    suite: 'src/modules/context/worker/context-worker-selection.test.ts',
    expectedFailureTestPattern: 'rejects a vector query when its exact Query grant becomes ambiguous before selection',
  },
];
