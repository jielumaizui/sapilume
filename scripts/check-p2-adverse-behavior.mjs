import { readdirSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createP2GateRuntime } from './p2-gate-runtime.mjs';

const repoRoot = realpathSync(resolve(fileURLToPath(new URL('..', import.meta.url))));
const runtime = createP2GateRuntime({ errorCode: 'P2_ADVERSE_BEHAVIOR_GATE_FAILED', repositoryRoot: repoRoot });
// This gate intentionally launches real child processes in several suites. A
// bounded worker pool keeps those process-level timeout contracts meaningful
// instead of letting host CPU oversubscription manufacture probe failures.
const maxWorkers = process.platform === 'win32' ? '2' : '4';

function testFilesUnder(workspace, root) {
  const workspaceRoot = resolve(repoRoot, workspace);
  const visit = (directory) =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) return visit(path);
      return /\.test\.tsx?$/u.test(entry.name) ? [relative(workspaceRoot, path).replaceAll('\\', '/')] : [];
    });
  return visit(resolve(workspaceRoot, root)).sort();
}

const firstPartyAgentAdapters = [
  { adapterRoot: 'workbuddy', connectorWorkspace: '@sapilume/workbuddy-connector', connectorRoot: 'apps/workbuddy-connector' },
  { adapterRoot: 'codex', connectorWorkspace: '@sapilume/codex-connector', connectorRoot: 'apps/codex-connector' },
  {
    adapterRoot: 'claude-code',
    connectorWorkspace: '@sapilume/claude-code-connector',
    connectorRoot: 'apps/claude-code-connector',
  },
  {
    adapterRoot: 'opencode',
    connectorWorkspace: '@sapilume/opencode-connector',
    connectorRoot: 'apps/opencode-connector',
  },
  { adapterRoot: 'hermes', connectorWorkspace: '@sapilume/hermes-connector', connectorRoot: 'apps/hermes-connector' },
  { adapterRoot: 'cline', connectorWorkspace: '@sapilume/cline-connector', connectorRoot: 'apps/cline-connector' },
  {
    adapterRoot: 'openclaw',
    connectorWorkspace: '@sapilume/openclaw-connector',
    connectorRoot: 'apps/openclaw-connector',
  },
];
const agentAdapterTests = firstPartyAgentAdapters.flatMap(({ adapterRoot }) => testFilesUnder('apps/core', `src/adapters/${adapterRoot}`));
const agentConnectorSuites = firstPartyAgentAdapters.map(({ connectorWorkspace, connectorRoot }) => [connectorWorkspace, testFilesUnder(connectorRoot, 'src')]);
const agentUiTests = testFilesUnder('apps/control-center', 'src/features/agents');
const suites = [
  [
    '@sapilume/core',
    [
      'src/adapters/sqlite/global-data-lifecycle.test.ts',
      'src/adapters/sqlite/global-schema-current.test.ts',
      'src/adapters/sqlite/global-schema-upgrade.test.ts',
      'src/adapters/sqlite/global-schema-adverse.test.ts',
      'src/modules/source-evidence/office-worker-pool.test.ts',
      'src/modules/source-evidence/worker/office-worker-parsers.test.ts',
      'src/modules/source-evidence/office-file-import.test.ts',
      'src/adapters/sqlite/global-source-directory.test.ts',
      'src/adapters/loopback-http/directory-bindings-routes.test.ts',
      'src/modules/source-evidence/source-conversation-history.test.ts',
      'src/modules/source-evidence/source-conversation-history-reader.test.ts',
      'src/adapters/loopback-http/conversation-history-routes.test.ts',
      'src/composition/export-composer.test.ts',
      'src/adapters/loopback-http/export-routes.test.ts',
      'src/adapters/cognition-model/cognition-json-adapter.test.ts',
      'src/adapters/cognition-model/openai-compatible-consolidation.test.ts',
      'src/adapters/cognition-model/model-output-schema.test.ts',
      'src/adapters/remote-model/openai-compatible-input-budget.test.ts',
      'src/adapters/remote-model/openai-compatible-embedding-adapter.test.ts',
      'src/adapters/remote-model/openai-compatible-reranker-adapter.test.ts',
      'src/adapters/remote-model/evidence-answer-json-adapter.test.ts',
      'src/application/model-profiles.test.ts',
      'src/adapters/loopback-http/data-lifecycle-model-purpose.test.ts',
      'src/adapters/sqlite/global-schema-embedding-migration.test.ts',
      'src/adapters/sqlite/global-schema-consolidation-migration.test.ts',
      'src/adapters/sqlite/global-schema-semantic-merge-migration.test.ts',
      'src/adapters/sqlite/global-schema-quality-moc-migration.test.ts',
      'src/adapters/sqlite/global-schema-model-receipt-binding-migration.test.ts',
      'src/adapters/sqlite/global-cognition-consolidation-owner.test.ts',
      'src/adapters/sqlite/global-cognition-relations.test.ts',
      'src/adapters/sqlite/global-cognition-owner.test.ts',
      'src/adapters/sqlite/global-cognition-quality.test.ts',
      'src/support/needs-attention.test.ts',
      'src/adapters/loopback-http/server-security.test.ts',
      'src/architecture/p2-quality-boundaries.test.ts',
      'src/support/read-models/global-read-models.test.ts',
      'src/support/durable-work/durable-work-runner.test.ts',
      'src/adapters/sqlite/global-cognition-organization.test.ts',
      'src/modules/context/cognition-vector-generation.test.ts',
      'src/modules/context/embedding-query-stage.test.ts',
      'src/modules/context/worker/context-worker-selection.test.ts',
      'src/modules/context/hybrid-retrieval-selector.test.ts',
      'src/modules/context/reranker-stage.test.ts',
      'src/modules/context/context-evidence-packager.test.ts',
      'src/modules/context/evidence-answer-stage.test.ts',
      'src/adapters/loopback-http/context-routes.test.ts',
      'src/modules/context/global-context.test.ts',
      'src/support/read-models/global-discovery-read-model.test.ts',
      'src/adapters/loopback-http/global-wire-contract.test.ts',
      'src/architecture/p2-evidence-answer-boundaries.test.ts',
      'src/composition/backup-restore.test.ts',
      'src/adapters/sqlite/retained-uninstall-repository.test.ts',
      'src/composition/installation-lifecycle-coordinator.test.ts',
      'src/composition/installation-lifecycle-baseline.test.ts',
      'src/modules/cognition/cognition-model-permission.test.ts',
      'src/modules/user-control/agent-catalog.test.ts',
      'src/architecture/p2-agent-adapter-boundaries.test.ts',
      'src/composition/root-agent-adapter-composition.test.ts',
      ...agentAdapterTests,
    ],
  ],
  [
    '@sapilume/control-center',
    [
      'src/features/conversation-history/conversation-history-model.test.ts',
      'src/features/directory-sync/directory-sync-model.test.tsx',
      'src/features/settings/ModelProfileCard.test.tsx',
      'src/features/cognition-workshop/WorkshopTimelineArtifactRow.test.tsx',
      'src/features/needs-attention/NeedsAttentionPanel.test.tsx',
      'src/session/SessionProvider.test.tsx',
      'src/app/AppShell.search-concurrency.test.tsx',
      'src/app/retrieval-degradation.test.ts',
      'src/app/EvidenceAnswerResults.test.tsx',
      'src/features/cognition-hive/ContextEvidenceLinks.test.tsx',
      ...agentUiTests,
    ],
  ],
  ...agentConnectorSuites,
];

for (const [workspace, paths] of suites) {
  if (!runtime.pnpm('--filter', workspace, 'exec', 'vitest', 'run', '--maxWorkers', maxWorkers, ...paths)) process.exit(1);
}

const fileCount = suites.reduce((count, [, paths]) => count + paths.length, 0);
console.log(`P2 adverse behavior gate: PASS (${fileCount} executable test files)`);
