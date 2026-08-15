import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = realpathSync(resolve(fileURLToPath(new URL('..', import.meta.url))));
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const suites = [
  ['@sapilume/core', [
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
    'src/adapters/loopback-http/conversation-history-routes.test.ts',
    'src/composition/export-composer.test.ts',
    'src/adapters/loopback-http/export-routes.test.ts',
    'src/adapters/cognition-model/openai-compatible-adapter.test.ts',
    'src/adapters/cognition-model/openai-compatible-consolidation.test.ts',
    'src/adapters/cognition-model/model-output-schema.test.ts',
    'src/adapters/remote-model/openai-compatible-embedding-adapter.test.ts',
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
    'src/composition/backup-restore.test.ts',
    'src/composition/uninstall-credential-cleanup.test.ts',
    'src/modules/cognition/cognition-model-permission.test.ts',
  ]],
  ['@sapilume/control-center', [
    'src/features/conversation-history/conversation-history-model.test.ts',
    'src/features/directory-sync/directory-sync-model.test.tsx',
    'src/features/settings/ModelProfileCard.test.tsx',
    'src/features/cognition-workshop/WorkshopTimelineArtifactRow.test.tsx',
    'src/features/needs-attention/NeedsAttentionPanel.test.tsx',
    'src/session/SessionProvider.test.tsx',
  ]],
];

for (const [workspace, paths] of suites) {
  const result = spawnSync(
    pnpm,
    ['--filter', workspace, 'exec', 'vitest', 'run', ...paths],
    { cwd: repoRoot, env: { ...process.env, CI: '1' }, stdio: 'inherit' },
  );
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const fileCount = suites.reduce((count, [, paths]) => count + paths.length, 0);
console.log(`P2 adverse behavior gate: PASS (${fileCount} executable test files)`);
