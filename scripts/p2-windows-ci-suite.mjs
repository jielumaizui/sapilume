import { resolve } from 'node:path';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';

const REPOSITORY_ROOT = resolve(import.meta.dirname, '..');

const CORE_AGENT_BOUNDARIES = [
  'src/adapters/agent-connector/agent-connector-binding.integration.test.ts',
  'src/adapters/agent-connector/agent-connector-gap-projection.test.ts',
  'src/adapters/loopback-http/agent-connector-routes.test.ts',
  'src/architecture/p2-agent-adapter-boundaries.test.ts',
  'src/architecture/import-cycles.test.ts',
];

const SUITES = Object.freeze({
  'claude-code': [
    ['--filter', '@sapilume/claude-code-connector', 'test'],
    [
      '--filter',
      '@sapilume/core',
      'exec',
      'vitest',
      'run',
      'src/adapters/claude-code/claude-code-hook-installer.test.ts',
      'src/adapters/claude-code/claude-code-conversation-history-reader.test.ts',
      'src/adapters/claude-code/claude-code-native-history-source.test.ts',
      'src/adapters/claude-code/platform/claude-code-windows-ci.integration.test.ts',
      ...CORE_AGENT_BOUNDARIES,
      'src/main.test.ts',
    ],
  ],
  cline: [
    ['--filter', '@sapilume/cline-connector', 'test:coverage'],
    ['--filter', '@sapilume/core', 'test:coverage'],
  ],
  codex: [
    ['--filter', '@sapilume/codex-connector', 'test'],
    [
      '--filter',
      '@sapilume/core',
      'exec',
      'vitest',
      'run',
      'src/adapters/codex/codex-cli-process.test.ts',
      'src/adapters/codex/codex-agent-adapter.test.ts',
      'src/adapters/codex/codex-agent-adapter-handshake.test.ts',
      'src/adapters/codex/codex-agent-catalog.integration.test.ts',
      'src/adapters/codex/codex-conversation-history-reader.test.ts',
      'src/adapters/codex/codex-native-history-source.test.ts',
      'src/adapters/codex/codex-rollout-history-source.test.ts',
      'src/adapters/codex/codex-session-end-watcher.test.ts',
      'src/adapters/codex/platform/windows-codex-probe.test.ts',
      'src/adapters/codex/platform/windows-process-identity.test.ts',
      'src/adapters/codex/codex-app-server-thread-client.test.ts',
      'src/adapters/codex/codex-app-server-real.integration.test.ts',
      'src/adapters/codex/codex-plugin-probe.test.ts',
      'src/adapters/codex/codex-plugin-installer.test.ts',
      'src/adapters/codex/codex-windows-ci.integration.test.ts',
      ...CORE_AGENT_BOUNDARIES,
    ],
  ],
  'core-lifecycle': [
    [
      '--filter',
      '@sapilume/agent-connector-bridge',
      'exec',
      'vitest',
      'run',
      'src/core-client.windows-credential.test.ts',
      'src/windows-desktop.test.ts',
      'src/windows-core-service.test.ts',
      'src/windows-desktop.windows-ci.integration.test.ts',
    ],
    [
      '--filter',
      '@sapilume/core',
      'exec',
      'vitest',
      'run',
      'src/platform/windows-platform.test.ts',
      'src/composition/install-layout.test.ts',
      'src/composition/installation-lifecycle-store.test.ts',
      'src/composition/installation-lifecycle-coordinator.test.ts',
      'src/composition/installation-lifecycle-repair.test.ts',
      'src/composition/lifecycle-external-effects.test.ts',
      'src/composition/lifecycle-core-start.integration.test.ts',
      'src/architecture/p2-platform-owner-boundaries.test.ts',
      'src/main.test.ts',
    ],
    ['test:p2-portable'],
    ['test:p2-lifecycle'],
    ['test:p2-restore'],
    ['test:p2-package'],
    ['test:p2-diagnostics'],
  ],
  hermes: [
    ['--filter', '@sapilume/hermes-connector', 'test:coverage'],
    ['--filter', '@sapilume/core', 'test:coverage'],
  ],
  openclaw: [
    ['--filter', '@sapilume/openclaw-connector', 'test:coverage'],
    ['--filter', '@sapilume/core', 'test:coverage'],
  ],
  opencode: [
    ['--filter', '@sapilume/opencode-connector', 'test:coverage'],
    ['--filter', '@sapilume/core', 'test:coverage'],
  ],
});

function fail(message) {
  throw new Error(`P2_WINDOWS_CI_SUITE_FAILED: ${message}`);
}

if (process.platform !== 'win32' || process.env.SAPILUME_ALLOW_WINDOWS_CI !== '1') {
  fail('requires an explicitly isolated Windows CI runner');
}
const suite = process.argv[2];
const commands = SUITES[suite];
if (commands === undefined || process.argv.length !== 3) fail('unknown or missing suite');

const runtime = createP2GateRuntime({
  errorCode: 'P2_WINDOWS_CI_SUITE_FAILED',
  repositoryRoot: REPOSITORY_ROOT,
  requireNativeHeaders: true,
});
for (const args of [['build'], ['typecheck'], ...commands]) {
  if (!runtime.pnpm(...args)) fail(`${suite} command failed: pnpm ${args.join(' ')}`);
}
process.stdout.write(`${JSON.stringify({ schema: 'P2_WINDOWS_CI_SUITE_RESULT_V1', suite, status: 'PASS' })}\n`);
