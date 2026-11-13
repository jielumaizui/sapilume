function hasAtomicContextCommit(contextOwner) {
  const transactionBodies = [...contextOwner.matchAll(/^([ \t]*)[^\n]*?repository\.transact\(\(\) => \{([\s\S]*?)\n\1\}\);/gm)].map((match) => match[2] ?? '');
  const body = transactionBodies.find(
    (candidate) => candidate.includes('finalRecheck(') && candidate.includes('repository.persist(') && candidate.includes('committer('),
  );
  if (body === undefined || /\b(?:setImmediate|queueMicrotask)\s*\(/.test(contextOwner)) return false;
  const currentAnswerPattern = new RegExp(
    [
      'const\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*this\\.dependencies\\.evidenceAnswer',
      '\\.isCurrent\\((prepared|candidate)\\.evidenceAnswer(?:,\\s*policyPayloadDigest)?\\)\\s*\\?\\s*\\2\\s*:',
      '\\s*\\{\\s*\\.\\.\\.\\2\\s*,\\s*\\.\\.\\.\\2\\.evidenceOnlyFallback\\s*\\}\\s*;',
    ].join(''),
  );
  const value = body.match(currentAnswerPattern)?.[1];
  if (value === undefined) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const calls = [
    new RegExp(`(?:this\\.dependencies\\.)?repository\\.finalRecheck\\(\\s*${escaped}\\s*,\\s*this\\.dependencies\\.nowMs\\(\\)\\s*,?\\s*\\)`),
    new RegExp(`(?:this\\.dependencies\\.)?repository\\.persist\\(\\s*${escaped}\\s*(?:,\\s*this\\.dependencies\\.retentionDays\\(\\))?\\s*\\)`),
    new RegExp(`committer\\(\\s*${escaped}\\s*\\)`),
  ];
  const positions = calls.map((pattern) => body.search(pattern));
  return (
    positions.every((position) => position >= 0) &&
    positions[0] < positions[1] &&
    positions[1] < positions[2] &&
    calls.every((pattern) => (body.match(new RegExp(pattern.source, 'g'))?.length ?? 0) === 1)
  );
}

export function analyzeContextContract(files, isProductionPath) {
  let definition = {};
  try {
    definition = JSON.parse(files['package.json'] ?? '{}');
  } catch {
    // Governance reports the malformed package definition separately.
  }
  const contextRunner = definition.scripts?.['test:performance:p1-global:context'] ?? '';
  const contextPerformance = files['apps/core/performance/p1-global-context.test.ts'] ?? '';
  const contextPool = files['apps/core/src/modules/context/context-worker-pool.ts'] ?? '';
  const contextProtocol = files['apps/core/src/modules/context/worker/context-worker-protocol.ts'] ?? '';
  const contextEntry = files['apps/core/src/modules/context/worker/context-worker-entry.ts'] ?? '';
  const contextSelection = files['apps/core/src/modules/context/worker/context-worker-selection.ts'] ?? '';
  const contextPoolTests = files['apps/core/src/modules/context/context-worker-pool.test.ts'] ?? '';
  const contextRepository = files['apps/core/src/adapters/sqlite/context-repository.ts'] ?? '';
  const contextConfiguration = files['apps/core/src/modules/context/context-configuration.ts'] ?? '';
  const configurationCatalog = files['apps/core/src/application/configuration-catalog.ts'] ?? '';
  const contextGrantRecheck = contextRepository.match(/finalRecheck\([\s\S]{0,5000}?\n(?: {2})?\}/)?.[0] ?? '';
  const contextGrantQuery = contextGrantRecheck.match(/SELECT scope_json FROM dl_data_use_grants[\s\S]{0,600}?`,\s*prepared\.request\.userId/)?.[0] ?? '';
  const contextGrantScope = contextGrantRecheck.match(/const (?:requestScope|scope) = exactDataUseScope[\s\S]{0,800}?(?:return 'REJECTED'|return;)/)?.[0] ?? '';
  const dataLifecycleOwner = files['apps/core/src/modules/data-lifecycle/data-lifecycle.ts'] ?? '';
  const contextOwner = files['apps/core/src/modules/context/context.ts'] ?? '';
  const agentRuntime = files['apps/core/src/modules/agent-runtime/agent-runtime.ts'] ?? '';
  const agentRuntimeContract = files['apps/core/src/modules/agent-runtime/agent-runtime-contract.ts'] ?? '';
  const committedOutcomeBlock = agentRuntimeContract.match(/export const CommittedContextDeliveryOutcomeSchema = z\.enum\(\[[\s\S]*?\]\);/)?.[0] ?? '';
  const contextDeliveryTable =
    (files['db/global-migrations/0003_cognition_context_contract.sql'] ?? '').match(/CREATE TABLE ar_context_delivery_results \([\s\S]*?\n\);/)?.[0] ?? '';
  const p3ContextHistoryMigration = files['db/global-migrations/0034_p3_run_context_history.sql'] ?? '';
  const coreStack = files['apps/core/src/composition/core-stack.ts'] ?? '';
  const retrievalStack = files['apps/core/src/composition/retrieval-stack.ts'] ?? '';
  const contextProduction = Object.entries(files)
    .filter(
      ([path]) =>
        isProductionPath(path) &&
        (path.includes('/modules/context/') ||
          path.endsWith('/adapters/sqlite/context-repository.ts') ||
          path.endsWith('/modules/agent-runtime/agent-runtime.ts') ||
          path.endsWith('/composition/core-stack.ts')),
    )
    .map(([, text]) => text)
    .join('\n');
  const timeoutRowProof =
    p3ContextHistoryMigration.length > 0
      ? new RegExp(
          String.raw`const rowsAfterTwoTimeouts = \{[\s\S]{0,220}?runs: rowsBeforeTimeout\.runs \+ 2,` +
            String.raw`[\s\S]{0,100}?deliveries: rowsBeforeTimeout\.deliveries \+ 2,[\s\S]{0,80}?\};`,
        ).test(contextPerformance) &&
        (contextPerformance.match(/toEqual\(rowsAfterTwoTimeouts\)/g)?.length ?? 0) === 2 &&
        !/toEqual\(rowsBeforeTimeout\)/.test(contextPerformance)
      : /toEqual\(rowsBeforeTimeout\)/.test(contextPerformance);
  return {
    runner:
      /(?:^|&&\s*)pnpm build(?:\s*&&|$)/.test(contextRunner) &&
      (contextRunner.match(/performance\/p1-global-context\.test\.ts/g)?.length ?? 0) === 1 &&
      !/(?:^|\s)(?:-t|--testNamePattern)(?:\s|=)/.test(contextRunner),
    executableDenominator:
      /const NORMAL_WARMUPS = 3;/.test(contextPerformance) &&
      /const NORMAL_SAMPLES = 30;/.test(contextPerformance) &&
      /const CONCURRENCY = 8;/.test(contextPerformance) &&
      /const CONTEXT_CORPUS_SIZE = 5_000;/.test(contextPerformance) &&
      /toBe\(CONTEXT_CORPUS_SIZE\)/.test(contextPerformance) &&
      /let executed = false;/.test(contextPerformance) &&
      /executed = true;/.test(contextPerformance) &&
      /afterAll\([\s\S]*if \(!executed\)/.test(contextPerformance),
    productionPool:
      /buildRetrievalStack/.test(coreStack) &&
      /new ContextWorkerPool\(\{ databasePath: input\.databasePath \}\)/.test(retrievalStack) &&
      /new ContextWorkerPool\(/.test(contextPerformance) &&
      /dist\/modules\/context\/worker\/context-worker-entry\.js/.test(contextPerformance) &&
      /CONTEXT_WORKER_POOL_DEFAULT_SIZE = 1/.test(contextProtocol) &&
      /CONTEXT_WORKER_POOL_MAX_SIZE = 2/.test(contextProtocol) &&
      /openReadonlyDatabase\(databasePath, 250\)/.test(contextEntry) &&
      /readonly Context candidate selection/.test(files['apps/core/src/modules/context/worker/context-worker-selection.test.ts'] ?? ''),
    referenceOnlyChild:
      /candidateRefs: z\.array\(ContextCandidateRefSchema\)\.max\(100\)/.test(contextProtocol) &&
      !/\b(?:statement|renderedContent|content)\s*:/.test(contextProtocol) &&
      !/\b(?:fetch|https?|keychain)\s*\(/i.test(`${contextEntry}\n${contextSelection}`) &&
      !/\bopenDatabase\s*\(/.test(`${contextEntry}\n${contextSelection}`),
    budgets:
      /expect\(normal\.p95\)\.toBeLessThanOrEqual\(350\)/.test(contextPerformance) &&
      /expect\(normal\.p99\)\.toBeLessThanOrEqual\(1_000\)/.test(contextPerformance) &&
      /expect\(normal\.max\)\.toBeLessThanOrEqual\(1_500\)/.test(contextPerformance) &&
      /expect\(normal\.lagP99Ms\)\.toBeLessThanOrEqual\(30\)/.test(contextPerformance) &&
      /expect\(timeoutMs\)\.toBeLessThanOrEqual\(1_750\)/.test(contextPerformance) &&
      /rssBytes <= 256 \* 1024 \* 1024/.test(contextPerformance) &&
      /const CONTEXT_DEADLINE_MS = 1_500;/.test(contextPerformance) &&
      /toEqual\(\{ maxItems: 10, maxChars: expect\.any\(Number\) \}\)/.test(contextPerformance) &&
      /Buffer\.byteLength\(delivered\.content \?\? '', 'utf8'\)/.test(contextPerformance) &&
      /source=HEALTHY/.test(contextPerformance) &&
      /toBeLessThanOrEqual\(2_200\)/.test(contextPerformance) &&
      /\[CONTEXT_HARD_TIMEOUT_MS_KEY\]: \{[\s\S]{0,180}?hardMaximum: 1500,[\s\S]{0,80}?applyMode: 'NEXT_RUN'/.test(contextConfiguration) &&
      /\[CONTEXT_OUTPUT_BUDGET_CHARS_KEY\]: \{[\s\S]{0,180}?hardMaximum: 2200,[\s\S]{0,80}?applyMode: 'NEXT_RUN'/.test(contextConfiguration) &&
      /\[CONTEXT_MAX_ITEMS_KEY\]: \{[\s\S]{0,180}?hardMaximum: 20,[\s\S]{0,80}?applyMode: 'NEXT_RUN'/.test(contextConfiguration) &&
      /contextTimeoutMs: timeout\.effectiveValue/.test(configurationCatalog) &&
      /contextMaxItems: maxItems\.effectiveValue/.test(configurationCatalog) &&
      /contextMaxChars: maxChars\.effectiveValue/.test(configurationCatalog) &&
      /deadlineMs = startedAt \+ record\.contextTimeoutMs/.test(agentRuntime) &&
      /maxItems: record\.contextMaxItems/.test(agentRuntime) &&
      /outputBudgetChars: record\.contextMaxChars/.test(agentRuntime) &&
      /CONTEXT_WORKER_IPC_MAX_BYTES = 128 \* 1024/.test(contextProtocol),
    faultProof:
      /process\.kill\(worker\.pid, 'SIGSTOP'\)/.test(contextPerformance) &&
      /toEqual\(\['TIMEOUT', 'TIMEOUT'\]\)/.test(contextPerformance) &&
      /const rowCounts = \(\) => \(\{/.test(contextPerformance) &&
      /const rowsBeforeTimeout = rowCounts\(\)/.test(contextPerformance) &&
      /runs:[\s\S]*ar_run_coordination_records/.test(contextPerformance) &&
      /deliveries:[\s\S]*ar_context_delivery_results/.test(contextPerformance) &&
      timeoutRowProof &&
      /waitForExit\(stoppedWorkers/.test(contextPerformance) &&
      /old\.pid === worker\.pid/.test(contextPerformance) &&
      /'slow'/.test(contextPoolTests) &&
      /'stale-first'/.test(contextPoolTests) &&
      /'crash'/.test(contextPoolTests) &&
      /ContextSelectionUnavailable/.test(contextPoolTests),
    atomicOwner:
      hasAtomicContextCommit(contextOwner) &&
      (p3ContextHistoryMigration.length > 0
        ? /settleExposureInContextTransaction/.test(agentRuntime)
        : /insertRunWithDeliveryInContextTransaction/.test(agentRuntime)) &&
      /use_kind = 'CONTEXT_DELIVERY'/.test(contextRepository) &&
      /owner\.context_watermark !== prepared\.contextWatermark/.test(contextRepository),
    exactGrantRecheck:
      /FROM dl_data_use_grants/.test(contextGrantQuery) &&
      /use_kind = 'CONTEXT_DELIVERY' AND state = 'granted'/.test(contextGrantQuery) &&
      /user_id = \?/.test(contextGrantQuery) &&
      !/generation = \?/.test(contextGrantQuery) &&
      /SELECT current_generation FROM dl_data_use_generations/.test(contextGrantRecheck) &&
      /permissionGeneration !== prepared\.request\.contextPermissionGeneration/.test(contextGrantRecheck) &&
      /dataUseGrantCovers\(\s*'CONTEXT_DELIVERY'/.test(contextGrantScope) &&
      /prepared\.request\.userId/.test(contextGrantRecheck) &&
      /prepared\.request\.agentRegistrationId/.test(contextGrantScope) &&
      /prepared\.request\.contextPermissionGeneration/.test(contextGrantRecheck) &&
      !/agent_registration_id|IS NULL|IS \?|=== null \|\|/.test(`${contextGrantQuery}\n${contextGrantScope}`) &&
      /dataUseGrantCovers\(/.test(dataLifecycleOwner) &&
      !/grant\.(?:agentRegistrationId|sourceId|operationId|processingLocation|providerId|profileGeneration)/.test(dataLifecycleOwner),
    timeoutOutcomeOwner: (() => {
      if (p3ContextHistoryMigration.length > 0) {
        const outcomeSchema = agentRuntimeContract.match(/export const ContextDeliveryOutcomeSchema = z\.enum\(\[[\s\S]*?\]\);/)?.[0] ?? '';
        const exposureTable = p3ContextHistoryMigration.match(/CREATE TABLE ar_context_delivery_results_next \([\s\S]*?\n\);/)?.[0] ?? '';
        const timeoutSettlement = agentRuntime.match(/private async resolveTimeout\([\s\S]*?this\.repository\.settleExposure\(\{[\s\S]*?\n\s*\}\);/)?.[0] ?? '';
        return (
          /'PREPARED'[\s\S]*'EMPTY'[\s\S]*'TIMEOUT'[\s\S]*'INDEX_STALE'[\s\S]*'UNAVAILABLE'[\s\S]*'REJECTED'/.test(outcomeSchema) &&
          /CommittedContextDeliveryOutcomeSchema = ContextDeliveryOutcomeSchema/.test(agentRuntimeContract) &&
          /status TEXT NOT NULL CHECK \(status IN \('PREPARING', 'SETTLED'\)\)/.test(exposureTable) &&
          /'TIMEOUT'/.test(exposureTable) &&
          /outcome IN \('TIMEOUT', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED'\)/.test(exposureTable) &&
          /outcome: 'TIMEOUT'/.test(timeoutSettlement) &&
          /contextPackIdentity: null/.test(timeoutSettlement) &&
          /return \{ transient: true, outcome: 'TIMEOUT',[\s\S]*delivery \}/.test(agentRuntime)
        );
      }
      return (
        /readonly transient: true/.test(agentRuntime) &&
        /private async resolveTimeout\([\s\S]*repository\.settleExposure\([\s\S]*outcome: 'TIMEOUT'/.test(agentRuntime) &&
        /return \{ transient: true, outcome: 'TIMEOUT',[\s\S]*delivery \}/.test(agentRuntime) &&
        !/'TIMEOUT'/.test(committedOutcomeBlock) &&
        /'PREPARED'[\s\S]*'EMPTY'[\s\S]*'INDEX_STALE'[\s\S]*'UNAVAILABLE'[\s\S]*'REJECTED'/.test(committedOutcomeBlock) &&
        !/'TIMEOUT'/.test(contextDeliveryTable) &&
        /'PREPARED'[\s\S]*'EMPTY'[\s\S]*'INDEX_STALE'[\s\S]*'UNAVAILABLE'[\s\S]*'REJECTED'/.test(contextDeliveryTable)
      );
    })(),
    noFallback:
      !/\bworker_threads\b|\bsearchContextCandidates\b|\bContextLexicalCandidatePort\b/.test(contextProduction) &&
      /no request ever falls back to the main thread/.test(contextPool),
  };
}
