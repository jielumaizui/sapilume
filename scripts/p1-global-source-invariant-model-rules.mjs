export function analyzeModelOwnerRules(sources) {
  const {
    files,
    i18nMessages,
    modelRoleMigration,
    modelDataUseMigration,
    embeddingVectorMigration,
    modelRoleContract,
    modelAdapter,
    llmJsonClient,
    modelTransport,
    embeddingAdapter,
    vectorGeneration,
    vectorStore,
    backupRestore,
    retainedUninstallRepository,
    modelProfileService,
    userControlRoutes,
    settingsPage,
    modelCard,
    dataLifecycleRoutes,
    cognitionCoordinator,
    cognitionModelPermission,
    cognitionRemotePermissionFence,
    cognitionSnapshotCodec,
    lifecycleContract,
    coreStack,
  } = sources;
  const modelClient = files['apps/control-center/src/api/model-profile-client.ts'] ?? '';
  const modelPurposes = files['apps/core/src/modules/user-control/model-purpose-catalog.ts'] ?? '';
  const inputPermission = files['apps/core/src/modules/data-lifecycle/model-input-permission.ts'] ?? '';
  const modelAuthorization = files['apps/core/src/application/model-processing-authorization.ts'] ?? '';
  return {
    modelRoleContract: {
      migration:
        /model_role TEXT NOT NULL CHECK \(model_role IN \('LLM', 'EMBEDDING', 'RERANKER'\)\)/.test(modelRoleMigration) &&
        /destination_json TEXT NOT NULL/.test(modelRoleMigration) &&
        /ON uc_cognition_model_profiles \(model_role\) WHERE state = 'active'/.test(modelRoleMigration) &&
        /'redirect', 'deny'/.test(modelRoleMigration) &&
        /json_extract\(scope_json, '\$\.processingLocation\.value'\) = 'LOCAL'/.test(modelRoleMigration) &&
        !/processing_location TEXT/.test(modelRoleMigration) &&
        /schema_version = 14/.test(modelRoleMigration),
      contract:
        /ModelRoleSchema = z\.enum\(\['LLM', 'EMBEDDING', 'RERANKER'\]\)/.test(modelRoleContract) &&
        /ModelDestinationPolicySchema/.test(modelRoleContract) &&
        /freezeModelDestination/.test(modelRoleContract) &&
        /modelDestinationMatches/.test(modelRoleContract) &&
        /scheme: z\.literal\('https'\)/.test(modelRoleContract) &&
        /redirect: z\.literal\('deny'\)/.test(modelRoleContract) &&
        !/classifyModelEndpoint/.test(modelRoleContract) &&
        !/ModelProcessingLocationSchema/.test(modelRoleContract) &&
        /z\.enum\(\['REMOTE'\]\)/.test(lifecycleContract),
      ownerWiring:
        /role: ModelRole/.test(modelProfileService) &&
        /rerankerAdapterFactory/.test(modelProfileService) &&
        /capabilityFingerprint/.test(modelProfileService) &&
        /postLlmJson/.test(modelAdapter) &&
        /postRemoteModelJson/.test(llmJsonClient) &&
        /MODEL_DESTINATION_DRIFT/.test(modelTransport) &&
        /redirect: 'manual'/.test(modelTransport) &&
        /modelTransport/.test(coreStack) &&
        /activateProfile/.test(files['apps/core/src/adapters/sqlite/model-profile-repository.ts'] ?? '') &&
        /model_role = \?/.test(files['apps/core/src/adapters/sqlite/model-profile-repository.ts'] ?? ''),
      part2: (() => {
        // GET handlers stay pure reads: every mutating call in the routes
        // file belongs to a POST/PUT handler.
        const mutatingCalls = [...userControlRoutes.matchAll(/(?:\.saveModelProfile|\.smokeModelProfile|\.activateModelProfile|activityLog\.record)\(/g)];
        const getZeroWrite = mutatingCalls.every((match) => {
          const before = userControlRoutes.slice(0, match.index);
          const lastHandler = /app\.(get|post|put|patch|delete)\(/g;
          let handler = null;
          for (const handlerMatch of before.matchAll(lastHandler)) handler = handlerMatch[1];
          return handler === 'post' || handler === 'put';
        });
        return {
          httpSurface:
            /app\.get\('\/api\/v1\/model-profiles'/.test(userControlRoutes) &&
            /MODEL_PROFILE_ROUTES/.test(userControlRoutes) &&
            /segment: 'llm'/.test(userControlRoutes) &&
            /segment: 'embedding'/.test(userControlRoutes) &&
            /segment: 'reranker'/.test(userControlRoutes) &&
            /app\.put\(basePath/.test(userControlRoutes) &&
            /app\.post\(`\$\{basePath\}\/smoke`/.test(userControlRoutes) &&
            /app\.post\(`\$\{basePath\}\/activate`/.test(userControlRoutes) &&
            /ModelProfilesOverviewResponseSchema/.test(userControlRoutes) &&
            !/localProcessingGranted/.test(userControlRoutes) &&
            getZeroWrite,
          webSurface:
            /ModelRolesPanel/.test(settingsPage) &&
            !/ModelRoleUnavailableCard/.test(settingsPage) &&
            /modelProfilesOverview/.test(modelClient) &&
            /app\.get\('\/api\/v1\/model-profiles'/.test(userControlRoutes) &&
            /role="EMBEDDING"/.test(settingsPage) &&
            /role="RERANKER"/.test(settingsPage) &&
            /settingsRerankerGrantRequired/.test(i18nMessages) &&
            !/settingsModelRoleUnavailable/.test(i18nMessages) &&
            !/settingsModelLocalGrant/.test(i18nMessages) &&
            !/localProcessingGranted/.test(modelCard) &&
            /destination\.host/.test(modelCard),
        };
      })(),
    },
    modelDataUseContract: {
      migration:
        /'\$\.modelRole', json\('\{"mode":"ANY"\}'\)/.test(modelDataUseMigration) &&
        /'\$\.modelPurpose', json\('\{"mode":"ANY"\}'\)/.test(modelDataUseMigration) &&
        /'\$\.destinationFingerprint', json\('\{"mode":"ANY"\}'\)/.test(modelDataUseMigration) &&
        /WHERE use_kind = 'MODEL_PROCESSING' AND state = 'granted'/.test(modelDataUseMigration) &&
        /MODEL_PERMISSION_SNAPSHOT_STALE_MIGRATION/.test(modelDataUseMigration) &&
        /schema_version = 15/.test(modelDataUseMigration),
      contract:
        /modelRole: dataUseDimensionSchema/.test(lifecycleContract) &&
        /modelPurpose: dataUseDimensionSchema/.test(lifecycleContract) &&
        /destinationFingerprint: dataUseDimensionSchema/.test(lifecycleContract) &&
        /dimensionCovers\(grantScope\.modelRole/.test(lifecycleContract) &&
        /dimensionCovers\(grantScope\.modelPurpose/.test(lifecycleContract) &&
        /dimensionCovers\(grantScope\.destinationFingerprint/.test(lifecycleContract),
      ownerWiring:
        /const modelPurpose = operation\.modelPurpose/.test(cognitionCoordinator) &&
        /freezeCognitionModelPermission\([\s\S]{0,500}modelPurpose/.test(cognitionCoordinator) &&
        /cognitionModelPermissionScope\(model, modelPurpose\)/.test(cognitionModelPermission) &&
        /contractVersion: 3/.test(cognitionModelPermission) &&
        /freezeModelInputPermissions/.test(cognitionModelPermission) &&
        /\.\.\.inputPermissions\[0\]!/.test(cognitionModelPermission) &&
        /permissionId: grant\.permissionId/.test(inputPermission) &&
        /permissionGeneration: grant\.generation/.test(inputPermission) &&
        /const permissionScope: DataUseScope = sourceId === null \? scope : \{ \.\.\.scope, source: \{ mode: 'EXACT', value: sourceId \} \}/.test(
          inputPermission,
        ) &&
        /scope: permissionScope/.test(inputPermission) &&
        /permissionGeneration: grant\.generation, permissionScope/.test(inputPermission) &&
        /modelPurpose: CognitionModelPurpose/.test(cognitionModelPermission) &&
        /modelPurpose,/.test(cognitionModelPermission) &&
        /scope: snapshot\.permissionScope/.test(cognitionRemotePermissionFence) &&
        /grant\?\.permissionId === snapshot\.permissionId/.test(cognitionRemotePermissionFence) &&
        /grant\.generation === snapshot\.permissionGeneration/.test(cognitionRemotePermissionFence) &&
        /modelInputPermissionsCurrent/.test(cognitionRemotePermissionFence) &&
        /permission\.permissionScope\.source\.value === sourceId/.test(cognitionRemotePermissionFence) &&
        /snapshot\.contractVersion === 3/.test(cognitionSnapshotCodec) &&
        /snapshot\.inputPermissions !== undefined/.test(cognitionSnapshotCodec),
      httpWeb:
        /assertModelProcessingProfile\(options\.userControl\.listCognitionModelProfiles\(\)/.test(dataLifecycleRoutes) &&
        /modelDestinationFingerprint\(profile\.destination\)/.test(modelAuthorization) &&
        /modelPurposesForProfileRole\(profile\.role\)/.test(modelAuthorization) &&
        /modelPurposesForProfileRole\(profile\.role\)/.test(modelProfileService) &&
        /JUDGMENT_STANDARD_EXTRACTION: \{ owner: 'CG', roles: \['LLM'\]/.test(modelPurposes) &&
        /EMBEDDING_INDEX: \{ owner: 'CT', roles: \['EMBEDDING'\]/.test(modelPurposes) &&
        /RERANK: \{ owner: 'CT', roles: \['RERANKER'\]/.test(modelPurposes) &&
        /REMOTE_GRANTS\[role\]\.some/.test(modelCard) &&
        /modelRole: role/.test(modelCard) &&
        /purpose: 'EMBEDDING_INDEX'/.test(modelCard) &&
        /purpose: 'EMBEDDING_QUERY'/.test(modelCard) &&
        /purpose: 'JUDGMENT_STANDARD_EXTRACTION'/.test(modelCard) &&
        /modelPurpose: purpose/.test(modelCard) &&
        /destinationFingerprint: submitted\.profile\.destinationFingerprint/.test(modelCard),
      modelIdentity: /model: z\.string\(\)\.min\(1\)/.test(llmJsonClient) && /MODEL_IDENTITY_DRIFT/.test(llmJsonClient),
    },
    embeddingVectorContract: {
      migration:
        /limits_json TEXT NOT NULL/.test(embeddingVectorMigration) &&
        /model_role = 'EMBEDDING'/.test(embeddingVectorMigration) &&
        /CREATE TABLE app_cognition_vector_generations/.test(embeddingVectorMigration) &&
        /CREATE TABLE app_cognition_vector_items/.test(embeddingVectorMigration) &&
        /com\.sapilume\.cognition-model\.llm/.test(embeddingVectorMigration) &&
        /schema_version = 16/.test(embeddingVectorMigration),
      transportAndAdapter:
        /postRemoteModelJson/.test(embeddingAdapter) &&
        /MODEL_IDENTITY_DRIFT/.test(embeddingAdapter) &&
        /item\.embedding\.length !== this\.config\.dimension/.test(embeddingAdapter) &&
        /input: \[input\]/.test(embeddingAdapter) &&
        /input: string/.test(embeddingAdapter) &&
        /normalizeL2/.test(embeddingAdapter) &&
        /REMOTE_MODEL_MAX_RESPONSE_BYTES = 2 \* 1024 \* 1024/.test(modelTransport) &&
        /MODEL_ENDPOINT_REDIRECT/.test(modelTransport) &&
        /MODEL_REQUEST_TIMEOUT/.test(modelTransport),
      ownerGeneration:
        /modelPurpose: EMBEDDING_INDEX_MODEL_PURPOSE/.test(vectorGeneration) &&
        /deletion !== generation\.deletionGeneration/.test(vectorGeneration) &&
        /heads\.watermark !== generation\.cognitionWatermark/.test(vectorGeneration) &&
        /currentHeadDigest !== generation\.currentHeadDigest/.test(vectorGeneration) &&
        /status = 'RETIRED'/.test(vectorStore) &&
        /latestFailedGeneration/.test(vectorStore) &&
        /status IN \('FAILED', 'RETIRED'\)/.test(vectorStore) &&
        /vec_distance_cosine\(item\.vector/.test(vectorStore) &&
        /item\.revision_id IN \(SELECT CAST\(value AS TEXT\) FROM json_each\(\?\)\)/.test(vectorStore) &&
        /DELETE FROM app_cognition_vector_generations/.test(backupRestore),
      httpWeb:
        /MODEL_PROFILE_ROUTES/.test(userControlRoutes) &&
        /segment: 'embedding'/.test(userControlRoutes) &&
        /vector-index\/rebuild/.test(userControlRoutes) &&
        /saveModelProfile/.test(modelClient) &&
        /role="EMBEDDING"/.test(settingsPage) &&
        /rebuildVectorIndex/.test(modelCard) &&
        /vectorStatus\?\.readiness !== 'BUILDING'/.test(modelCard) &&
        /settingsEmbeddingVectorFailure/.test(modelCard) &&
        /settingsEmbeddingDescription/.test(i18nMessages),
      terminalCredentialOwnership:
        /FROM uc_credential_cleanup_operations/.test(retainedUninstallRepository) &&
        /modelProfileCredentialService\(row\.model_role\)/.test(retainedUninstallRepository) &&
        /owner_kind IN \('MODEL_PROFILE', 'AGENT_BINDING'\)/.test(retainedUninstallRepository),
      noFallback: !/Transformers\.js|transformers\.js|local model|provider fallback/i.test(`${embeddingAdapter}\n${vectorGeneration}\n${vectorStore}`),
    },
  };
}

// Protected priorities may classify only rows that survived the canonical rejection order.
function currentEligibilityDecision(worker, eligibility) {
  const compact = (source) => source.replace(/\s+/g, '');
  const protectedCall = [
    'retrievalEligibilityDecision(deliveryScoped,includeProtected?',
    "`CASE WHEN (${protectedPredicate('revision.cognitive_revision_id')})",
    "THEN ${PROTECTED_PRIORITY_SQL} ELSE 'ELIGIBLE' END`:undefined,)",
  ].join('');
  const canonicalDecision = [
    'export function retrievalEligibilityDecision(deliveryScoped: boolean, eligibleResultSql = "\'ELIGIBLE\'"): string {',
    '  return `CASE',
    "    ${deliveryScoped ? \"WHEN COALESCE(exception.decision, 'INHERIT') = 'DENY' THEN 'DELIVERY_DENIED'\" : ''}",
    '    WHEN NOT EXISTS (',
    "      SELECT 1 FROM json_each(revision.allowed_influence_json) WHERE value = 'RETRIEVAL'",
    "    ) THEN 'INFLUENCE_NOT_RETRIEVAL'",
    "    WHEN revision.temporal_validity IN ('EFFECTIVE_FROM', 'EFFECTIVE_DURING')",
    "      AND revision.effective_from_ms > ? THEN 'NOT_YET_EFFECTIVE'",
    "    WHEN revision.temporal_validity IN ('EXPIRES_AT', 'EFFECTIVE_DURING')",
    "      AND revision.expires_at_ms <= ? THEN 'TEMPORALLY_EXPIRED'",
    '    ELSE ${eligibleResultSql}',
    '  END`;',
    '}',
  ].join('\n');
  const decisionFunction = eligibility.match(/^export function retrievalEligibilityDecision\([\s\S]*?^\}/m)?.[0] ?? '';
  return (
    /const deliveryScoped = request\.consumer === 'CONTEXT';/.test(worker) &&
    compact(worker).includes(compact(protectedCall)) &&
    compact(decisionFunction) === compact(canonicalDecision) &&
    eligibility.includes("(${retrievalEligibilityDecision(deliveryScoped)}) = 'ELIGIBLE'")
  );
}

export function analyzeRetrievalRules(sources) {
  const {
    files,
    defaultPerformanceRunner,
    i18nMessages,
    hybridRetrievalMigration,
    retrievalSnapshotMigration,
    rerankerMigration,
    embeddingQueryStage,
    rerankerStage,
    rerankerAdapter,
    rerankerReceipt,
    hybridSelector,
    retrievalDegradation,
    retrievalEligibility,
    retrievalWorker,
    retrievalProtocol,
    contextRepository,
    contextExplanation,
    retrievalTraceWire,
    globalDiscovery,
    hybridPerformance,
    userControlRoutes,
    settingsPage,
  } = sources;
  return {
    hybridRetrievalContract: {
      migration:
        /CREATE TABLE ct_context_retrieval_traces/.test(hybridRetrievalMigration) &&
        /UNAVAILABLE_HISTORICAL/.test(hybridRetrievalMigration) &&
        /schema_version = 17/.test(hybridRetrievalMigration) &&
        /eligibility_digest TEXT/.test(retrievalSnapshotMigration) &&
        /relation_state TEXT/.test(retrievalSnapshotMigration) &&
        /DISABLED_CAPACITY/.test(retrievalSnapshotMigration) &&
        /ct_context_retrieval_traces_live_insert/.test(retrievalSnapshotMigration) &&
        /ct_context_retrieval_traces_immutable/.test(retrievalSnapshotMigration) &&
        /schema_version = 23/.test(retrievalSnapshotMigration),
      exactQueryGrant:
        /EMBEDDING_QUERY_MODEL_PURPOSE/.test(embeddingQueryStage) &&
        (embeddingQueryStage.match(/this\.sameAccess\(/g)?.length ?? 0) >= 2 &&
        /sameVectorAdmission\(current, admission\)/.test(embeddingQueryStage) &&
        /EMBEDDING_INDEX: \{ owner: 'CT', roles: \['EMBEDDING'\]/.test(files['apps/core/src/modules/user-control/model-purpose-catalog.ts'] ?? '') &&
        /EMBEDDING_QUERY: \{ owner: 'CT', roles: \['EMBEDDING'\]/.test(files['apps/core/src/modules/user-control/model-purpose-catalog.ts'] ?? '') &&
        /freezeModelInputPermissions/.test(embeddingQueryStage) &&
        /modelInputPermissionsCurrent/.test(embeddingQueryStage),
      filterFirstSelector:
        /consumer: z\.literal\('CONTEXT'\)/.test(retrievalProtocol) &&
        /consumer: z\.literal\('GLOBAL_SEARCH'\)/.test(retrievalProtocol) &&
        /return db\.transaction\(\(\) => \{[\s\S]{0,200}if \(!selectionAuthorized\(db, request\)\)/.test(retrievalWorker) &&
        /captureEligibilitySnapshot\(db, request, request\.vectorState === 'USED' && request\.vectorQuery !== null\)/.test(retrievalWorker) &&
        /function eligibilityEvaluation\(/.test(retrievalWorker) &&
        /const page = db\.groupedTuplePage\(/.test(retrievalWorker) &&
        /WHERE revision_id > \?/.test(retrievalWorker) &&
        /ORDER BY revision_id LIMIT 1024/.test(retrievalWorker) &&
        /if \(page\.rowCount < 1024\) break/.test(retrievalWorker) &&
        /afterRevision = page\.lastKey!/.test(retrievalWorker) &&
        /hash\.update\(page\.members\.slice\(1, -1\)\)/.test(retrievalWorker) &&
        (retrievalWorker.match(/LEFT JOIN cg_delivery_exceptions/g)?.length ?? 0) === 1 &&
        /WITH eligible AS \(\$\{eligibleRelation\.sql\}\)/.test(retrievalWorker) &&
        /eligibleRevisionIds: snapshot\.eligibleRevisionIds/.test(retrievalWorker) &&
        /relation\.lifecycle_state = 'ACTIVE'/.test(retrievalWorker) &&
        /JOIN eligible ON eligible\.revision_id = neighbours\.revision_id/.test(retrievalWorker) &&
        currentEligibilityDecision(retrievalWorker, retrievalEligibility) &&
        /retrievalEligibilityPredicate\(true\)/.test(contextRepository) &&
        /retrievalEligibilityPredicate\(false\)/.test(globalDiscovery) &&
        /WHEN NOT EXISTS \([\s\S]{0,120}allowed_influence_json[\s\S]{0,80}RETRIEVAL/.test(retrievalEligibility) &&
        !/app_cognition_fts/.test(globalDiscovery),
      traceAndDegradation:
        /INSERT INTO ct_context_retrieval_traces/.test(contextRepository) &&
        /new SqliteContextExplanationReader\(this\.db\)\.readExplanation\(packId\)/.test(contextRepository) &&
        /JOIN ct_context_retrieval_traces AS trace/.test(contextExplanation) &&
        /prepared\.retrievalTrace\.deletionGeneration/.test(contextRepository) &&
        /selection\.retrievalTrace\.deletionGeneration/.test(globalDiscovery) &&
        /owner\.context_watermark !== selection\.contextWatermark/.test(globalDiscovery) &&
        /LiveRetrievalTraceResponseSchema/.test(retrievalTraceWire) &&
        /cognitionRetrieval/.test(globalDiscovery) &&
        /INDEX_STALE/.test(globalDiscovery) &&
        /retrievalDegradationMessage/.test(files['apps/control-center/src/app/AppShell.tsx'] ?? '') &&
        /DISABLED_CAPACITY/.test(retrievalDegradation) &&
        /DISABLED_PROVENANCE/.test(retrievalDegradation) &&
        !/provider fallback/i.test(`${embeddingQueryStage}\n${hybridSelector}\n${retrievalWorker}`),
      performance:
        /test:performance:p2-hybrid/.test(defaultPerformanceRunner) &&
        /createCorpus\(10_000\)/.test(hybridPerformance) &&
        /createCorpus\(100_000\)/.test(hybridPerformance) &&
        /maxEventLoopLagMs/.test(hybridPerformance) &&
        /CHILD_RSS_MAX_BYTES/.test(hybridPerformance) &&
        /CONTEXT_WORKER_IPC_MAX_BYTES/.test(hybridPerformance) &&
        /eligibleCount: 9_999/.test(hybridPerformance) &&
        /installRelationFanout\(db, 320\)/.test(hybridPerformance) &&
        /relationCandidateCount/.test(hybridPerformance) &&
        (hybridPerformance.match(/pool\.recheck\(/g)?.length ?? 0) === 2 &&
        /rechecks\.durationMs\)\.toBeLessThan\(500\)/.test(hybridPerformance),
    },
    rerankerContract: {
      migration:
        /model_role TEXT NOT NULL CHECK \(model_role IN \('LLM', 'EMBEDDING', 'RERANKER'\)\)/.test(rerankerMigration) &&
        /rerank_state TEXT NOT NULL/.test(rerankerMigration) &&
        /UNAVAILABLE_HISTORICAL/.test(rerankerMigration) &&
        /schema_version = 24/.test(rerankerMigration),
      exactGrantAndEligibilityFence:
        /freezeModelInputPermissions/.test(rerankerStage) &&
        /modelInputPermissionsCurrent/.test(rerankerStage) &&
        /expected\.inputPermissions\.every/.test(rerankerStage) &&
        (rerankerStage.match(/this\.recheck\(input\.recheckEligibility\)/g)?.length ?? 0) === 2 &&
        /kind: z\.literal\('RECHECK'\)/.test(retrievalProtocol) &&
        /recheckContextCandidateSelection/.test(retrievalWorker) &&
        /owner\.watermark !== request\.cognitionWatermark/.test(retrievalWorker) &&
        /owner\.context_watermark !== request\.contextWatermark/.test(retrievalWorker) &&
        /exactCandidateRefsEligible/.test(retrievalWorker) &&
        !/selectedAtMs/.test(retrievalProtocol) &&
        /recheckEligibility: \(\) =>/.test(hybridSelector),
      opaqueRemoteContract:
        /postRemoteModelJson/.test(rerankerAdapter) &&
        /MODEL_IDENTITY_DRIFT/.test(rerankerAdapter) &&
        /returnedAliases\.some\(\(alias\) => !aliases\.has\(alias\)\)/.test(rerankerAdapter) &&
        /right\.relevance_score - left\.relevance_score/.test(rerankerAdapter) &&
        /canonicalJson\(/.test(rerankerReceipt) &&
        /canonicalJson\(/.test(rerankerStage),
      webAndNoFallback:
        /segment: 'reranker'/.test(userControlRoutes) &&
        /role="RERANKER"/.test(settingsPage) &&
        /settingsRerankerGrantRequired/.test(i18nMessages) &&
        /RERANK_MESSAGES\[trace\.rerankState\]/.test(retrievalDegradation) &&
        !/ModelRoleUnavailableCard/.test(settingsPage) &&
        !/provider fallback/i.test(`${rerankerAdapter}\n${rerankerStage}\n${hybridSelector}`),
    },
  };
}
