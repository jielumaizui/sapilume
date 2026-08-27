import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function checkP2WindowsPhase2Contract(root, fail) {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const requireText = (source, text, detail) => {
    if (!source.includes(text)) fail(detail);
  };
  const coreClient = read('packages/agent-connector-bridge/src/core-client.ts');
  requireText(coreClient, 'function windowsLoopbackJson(', 'Windows connector loopback transport has no single node:http owner');
  requireText(
    coreClient,
    'const win32Response = await windowsLoopbackJson({\n        port: this.port,',
    'Windows connector request path bypasses the node:http loopback transport',
  );
  requireText(
    coreClient,
    [
      "if (process.platform === 'win32') {",
      "    const win32Response = await windowsLoopbackJson({ port: descriptor.port, method: 'GET', path: '/health/live', headers: {} });",
    ].join('\n'),
    'Windows runtime identity verification bypasses the node:http loopback transport',
  );
  const exportTarget = read('apps/core/src/composition/export-target.ts');
  requireText(exportTarget, 'secureNativeFiles.syncRegularFile(path)', 'export staging fsync bypasses the native owner');
  if (exportTarget.includes('O_RDONLY')) fail('export staging fsync reopens a read-only handle that Windows rejects');
  requireText(exportTarget, 'const relative = posix.join(subdirectory, fileName);', 'export manifest paths are not portable POSIX paths');
  requireText(
    read('apps/core/src/composition/lifecycle-operation-artifact-parent.ts'),
    'for (let depth = 1; depth < parentComponents.length; depth += 1)',
    'lifecycle operation artifact leaves nested intermediate directories unsealed on Windows',
  );
  const generation = read('apps/core/src/composition/data-generation-materializer.ts');
  if ((generation.match(/sealWindowsOwnerOnlyPath\(join\(dataDir, 'data-generation-owner\.scj1'\), false\)/gu) ?? []).length !== 1) {
    fail('data generation owner file is not sealed through one resume-safe Windows owner');
  }
  requireText(
    read('apps/core/src/composition/lifecycle-owned-artifact-cleanup.ts'),
    "for (const sidecar of ['sapilume.db-wal', 'sapilume.db-shm'])",
    'lifecycle data generation cleanup does not adopt the exact SQLite sidecars on Windows',
  );
  requireText(
    read('packages/agent-connector-bridge/native/secure_files_windows_owner.cc'),
    [
      '    if (snapshot.links != 1) {',
      '      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "owner-only file must have exactly one link: " + path);',
    ].join('\n'),
    'Windows owner-only sealing can rewrite the DACL of a hard-linked foreign file',
  );
  requireText(
    read('apps/core/src/composition/portable-restore-read-pass.ts'),
    'inventory.discard()',
    'portable restore read pass leaks inventory journal handles on failure',
  );
  const legacyGeneration = read('apps/core/src/composition/legacy-data-generation-materializer.ts');
  if ((legacyGeneration.match(/sealWindowsOwnerOnlyPath\(databasePath, false\)/gu) ?? []).length !== 2) {
    fail('legacy-copied database is not sealed on both backup failure and validation paths');
  }
  requireText(
    read('apps/core/src/adapters/codex/codex-plugin-probe.ts'),
    "|'[^']*'",
    'Codex TOML parser rejects the literal string form the official CLI writes on Windows',
  );
  requireText(
    read('apps/core/src/adapters/codex/codex-plugin-installer.ts'),
    'content.replaceAll(placeholder, JSON.stringify(resolveValue(this.layout)).slice(1, -1))',
    'Codex marketplace render does not JSON-escape placeholder values',
  );
  requireText(
    read('.github/workflows/p2-windows-reusable.yml'),
    'SAPILUME_WINDOWS_CI_SUITE: ${{ inputs.suite }}',
    'Windows Agent integration tests are not bound to their exact CI suite',
  );
  const reusable = read('.github/workflows/p2-windows-reusable.yml');
  requireText(reusable, "PLAYWRIGHT_BROWSERS_PATH = Join-Path $env:RUNNER_TEMP 'sapilume-playwright-browsers'", 'browser cache can escape the runner root');
  requireText(reusable, "if: inputs.suite == 'core-lifecycle'", 'Playwright browser installation is not scoped to core lifecycle');
  requireText(reusable, 'exec playwright install chromium', 'core lifecycle does not install its pinned Playwright browser');
  requireText(reusable, 'scripts/p2-windows-browser-receipt.mjs --output $receipt', 'installed Playwright browser has no inventory owner');
  const ciReceipt = read('scripts/p2-windows-ci-receipt.mjs');
  requireText(ciReceipt, "input.suite === 'core-lifecycle'", 'core lifecycle receipt does not require the browser inventory');
  requireText(ciReceipt, "schema: 'P2_WINDOWS_CI_RECEIPT_V4'", 'Windows CI receipt does not project its browser inventory contract');
  requireText(
    read('apps/core/src/test-support/windows-agent-cell.ts'),
    'if (probe.activeSuite !== undefined) {',
    'Windows Agent cell ownership can be overridden by an ambient foreign CLI',
  );
}
