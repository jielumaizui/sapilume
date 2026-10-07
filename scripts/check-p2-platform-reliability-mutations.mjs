import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import { isWindowsProcessStartupFailure } from './p2-gate-runtime.mjs';
import { PLATFORM_RELIABILITY_MUTATIONS } from './p2-platform-reliability/mutation-manifest.mjs';

const SOURCE_ROOT = resolve(import.meta.dirname, '..');
const SOURCE_DIRECTORIES = Object.freeze(['.github', 'apps', 'db', 'integrations', 'packages', 'scripts', 'tests']);
const SOURCE_ROOT_FILES = Object.freeze([
  '.clang-format',
  '.gitattributes',
  '.node-version',
  'biome.json',
  'package.json',
  'playwright.config.ts',
  'playwright.performance.config.ts',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'tsconfig.e2e.json',
  'vitest.workspace-source-aliases.ts',
]);

function replaceExactly(source, search, replacement, name) {
  const first = source.indexOf(search);
  if (first < 0 || source.indexOf(search, first + search.length) >= 0) {
    throw new Error(`${name}: mutation target must occur exactly once`);
  }
  return `${source.slice(0, first)}${replacement}${source.slice(first + search.length)}`;
}

function check(root) {
  return spawnSync(process.execPath, [join(root, 'scripts/check-p2-platform-reliability.mjs'), '--root', root], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
}

const scratch = mkdtempSync(join(tmpdir(), 'sapilume-platform-mutations-'));
try {
  for (const directory of SOURCE_DIRECTORIES) {
    cpSync(join(SOURCE_ROOT, directory), join(scratch, directory), {
      recursive: true,
      filter: (source) => !source.split(sep).some((segment) => ['node_modules', 'dist', 'coverage'].includes(segment)),
    });
  }
  for (const file of SOURCE_ROOT_FILES) cpSync(join(SOURCE_ROOT, file), join(scratch, file));
  const baseline = check(scratch);
  if (baseline.error !== undefined) throw new Error(`isolated baseline launcher failed: ${baseline.error.message}`);
  if (isWindowsProcessStartupFailure(baseline)) {
    throw new Error('isolated baseline failed to initialize with Windows status 0xC0000142');
  }
  if (baseline.status !== 0) throw new Error(`isolated baseline failed\n${baseline.stdout}\n${baseline.stderr}`);
  for (const [name, target, search, replacement] of PLATFORM_RELIABILITY_MUTATIONS) {
    const path = join(scratch, target);
    const original = readFileSync(path, 'utf8');
    writeFileSync(path, replaceExactly(original, search, replacement, name));
    const mutated = check(scratch);
    writeFileSync(path, original);
    if (mutated.error !== undefined) throw new Error(`${name}: checker launcher failed: ${mutated.error.message}`);
    if (isWindowsProcessStartupFailure(mutated)) {
      throw new Error(`${name}: checker failed to initialize with Windows status 0xC0000142`);
    }
    const output = `${mutated.stdout}${mutated.stderr}`;
    if (mutated.status === 0) {
      throw new Error(`${name}: mutation survived\n${output}`);
    }
    if (!output.includes('P2_PLATFORM_RELIABILITY_CHECK_FAILED')) {
      throw new Error(`${name}: checker exited ${mutated.status ?? 'without status'} without expected mutation failure evidence\n${output}`);
    }
    process.stdout.write(`P2 platform mutation killed: ${name}\n`);
  }
  process.stdout.write(`P2 platform mutation gate: PASS (${PLATFORM_RELIABILITY_MUTATIONS.length} mutations killed)\n`);
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 5 : 0, retryDelay: 100 });
}

// Cross-platform behavioral proofs for crash recovery and handle ownership.
// The adverse runner requires the unmutated suite to pass before each mutated
// suite must fail.
const { runP2AdverseMutationGate, runP2SourceAdverseMutationGate } = await import('./p2-adverse-mutation-runner.mjs');
runP2SourceAdverseMutationGate([
  {
    name: 'missing stable launcher resume does not publish the pinned target',
    target: 'apps/core/src/composition/package-upgrade-activation.ts',
    search: '    createUtf8RegularFileIfMissingOrExact(stored.path, target.content);\n',
    replacement: '',
    suite: 'src/composition/package-upgrade-launcher-swap.test.ts',
    testNamePattern: 'resumes when the old exact launcher was removed before the target was published',
  },
  {
    name: 'DACL seal failure leaks the opened output handle',
    target: 'apps/core/src/composition/backup-archive.ts',
    search: '      await handle.close();\n',
    replacement: '',
    suite: 'src/composition/backup-archive.test.ts',
    testNamePattern: 'closes a newly opened output when Windows owner-only sealing fails',
  },
  {
    name: 'native Windows error detail is discarded at the connector boundary',
    target: 'packages/agent-connector-bridge/src/safe-files.ts',
    search: "  throw new ConnectorPathRejected(code, path, nativeError?.message, process.platform === 'win32' ? error : undefined);\n",
    replacement: '  throw new ConnectorPathRejected(code, path);\n',
    package: '@sapilume/agent-connector-bridge',
    suite: 'src/safe-files-error.test.ts',
    testNamePattern: 'preserves the native Windows error detail when owner-only publication fails',
  },
]);

// Windows-only behavioral proof: the persisted owner DWORD boundary and the
// full activation behaviors must be killed by executable test failures, never
// by text inspection alone.
if (process.platform === 'win32') {
  runP2AdverseMutationGate([
    {
      name: 'persisted lock owner drops the Windows DWORD pid boundary',
      target: 'apps/core/src/composition/process-directory-lock.ts',
      search: "      (process.platform === 'win32' && value.pid! > 4294967295) ||\n",
      replacement: '',
      suite: 'src/composition/windows-process-identity.test.ts',
      expectedFailureTestPattern: 'maps a non-DWORD pid in the .* lock owner record',
    },
    {
      name: 'package upgrade keeps the retired stable launcher',
      target: 'apps/core/src/composition/package-upgrade-activation.ts',
      search: '      ? replaceStableLauncherForActivatedTarget(active, current.launcherControl.stableLauncher)\n',
      replacement: '      ? current.launcherControl.stableLauncher\n',
      suite: 'src/composition/package-upgrade-launcher-swap.test.ts',
      expectedFailureTestPattern:
        'replaces the installation stable launcher with the activated generation artifact on success|fails closed on a drifted stable launcher',
    },
    {
      name: 'stable launcher foreign drift is overwritten',
      target: 'apps/core/src/composition/package-upgrade-activation.ts',
      search: "  if (currentDigest !== stored.digest) throw invalid('stable launcher drifted from the lifecycle owner before replacement');\n",
      replacement: '',
      suite: 'src/composition/package-upgrade-launcher-swap.test.ts',
      expectedFailureTestPattern: 'fails closed on a drifted stable launcher',
    },
    {
      name: 'stable launcher replacement is not projected to the lifecycle store',
      target: 'apps/core/src/composition/package-upgrade-activation.ts',
      search: '        stableLauncher: replacedStableLauncher,\n',
      replacement: '',
      suite: 'src/composition/package-upgrade-launcher-swap.test.ts',
      expectedFailureTestPattern: 'replaces the installation stable launcher with the activated generation artifact on success',
    },
    {
      name: 'Windows verified exchange creates a replacement connection',
      target: 'packages/agent-connector-bridge/src/core-client.ts',
      search: 'return request(prepared);',
      replacement: 'return windowsLoopbackJson({ ...prepared, port: input.port });',
      package: '@sapilume/agent-connector-bridge',
      suite: 'src/core-client.test.ts',
      expectedFailureTestPattern:
        'sends the sensitive body on exactly the health-verified connection|isolates concurrent verified exchanges|' +
        'does not replace a connection when health explicitly closes it|bounds the sensitive response without retaining excess bytes',
    },
    {
      name: 'Windows exchange accepts the wrong runtime identity',
      target: 'packages/agent-connector-bridge/src/core-client.ts',
      search: 'parsed.data.runtimeId !== input.runtimeId ||',
      replacement: '',
      package: '@sapilume/agent-connector-bridge',
      suite: 'src/core-client.test.ts',
      expectedFailureTestPattern: 'rejects unverified health before preparing credentials:.*foreign-runtime',
    },
    {
      name: 'Windows connector data root ignores the explicit home directory owner',
      target: 'packages/agent-connector-bridge/src/core-client.ts',
      search: "options.localAppData ?? (options.homeDir === undefined ? process.env['LOCALAPPDATA'] : undefined) ??",
      replacement: "options.localAppData ?? process.env['LOCALAPPDATA'] ??",
      package: '@sapilume/agent-connector-bridge',
      suite: 'src/core-client.windows-credential.test.ts',
      expectedFailureTestPattern: 'uses the native platform data root instead of a macOS path on Windows',
    },
  ]);
}
