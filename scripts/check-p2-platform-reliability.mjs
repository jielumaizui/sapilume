import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const SUITES = ['claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode'];
const DELETED_PATHS = [
  'apps/core/src/composition/cline-plugin-lifecycle.ts',
  'apps/core/src/composition/core-service-uninstall.ts',
  'apps/core/src/composition/external-change-inventory.ts',
  'apps/core/src/composition/hermes-plugin-lifecycle.ts',
  'apps/core/src/composition/installer-opencode-plugin.test.ts',
  'apps/core/src/composition/installer.ts',
  'apps/core/src/composition/openclaw-plugin-lifecycle.ts',
  'apps/core/src/composition/opencode-plugin-lifecycle.ts',
];

function fail(message) {
  throw new Error(`P2_PLATFORM_RELIABILITY_CHECK_FAILED: ${message}`);
}

function repositoryRoot(argv) {
  if (argv.length === 0) return resolve(import.meta.dirname, '..');
  if (argv.length === 2 && argv[0] === '--root') return resolve(argv[1]);
  fail('usage: [--root <repository>]');
}

const root = repositoryRoot(process.argv.slice(2));
const read = (path) => readFileSync(join(root, path), 'utf8');
for (const path of ['.github/workflows/p2-windows-validation.yml', '.github/workflows/p2-windows-shared-preflight.yml']) {
  if (!existsSync(join(root, path))) fail(`Windows nine-cell workflow is missing: ${path}`);
}
const orchestrator = read('.github/workflows/p2-windows-validation.yml');
const sharedPreflight = read('.github/workflows/p2-windows-shared-preflight.yml');
const reusable = read('.github/workflows/p2-windows-reusable.yml');
const packageJson = JSON.parse(read('package.json'));

function requireText(source, text, detail) {
  if (!source.includes(text)) fail(detail);
}

function requireReadOnlyPermissions(source, expectedBlocks, detail) {
  const lines = source.split('\n');
  let blocks = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const start = /^(\s*)permissions:\s*$/u.exec(lines[index]);
    if (start === null) continue;
    blocks += 1;
    const indent = start[1].length;
    const entries = [];
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue;
      const currentIndent = line.length - line.trimStart().length;
      if (currentIndent <= indent) {
        index -= 1;
        break;
      }
      entries.push(line.trim());
    }
    if (entries.length !== 1 || entries[0] !== 'contents: read') fail(detail);
  }
  if (blocks !== expectedBlocks) fail(detail);
}

function triggerPathExists(pattern) {
  const wildcard = pattern.search(/[*?]/u);
  if (wildcard < 0) return existsSync(join(root, pattern));
  const prefix = pattern.slice(0, wildcard).replace(/\/$/u, '');
  if (existsSync(join(root, prefix))) return true;
  const parent = dirname(prefix);
  const leafPrefix = prefix.slice(parent.length + (parent === '.' ? 0 : 1));
  const absoluteParent = join(root, parent);
  return existsSync(absoluteParent) && readdirSync(absoluteParent, { encoding: 'utf8' }).some((name) => name.startsWith(leafPrefix));
}

requireText(orchestrator, 'workflow_dispatch:', 'Windows orchestrator has no manual trigger');
requireText(orchestrator, 'push:', 'Windows orchestrator has no publication trigger');
requireReadOnlyPermissions(orchestrator, 9, 'Windows orchestrator permissions drifted');
requireText(orchestrator, 'uses: ./.github/workflows/p2-windows-shared-preflight.yml', 'Windows orchestrator bypasses the shared preflight owner');
for (const suite of SUITES) {
  requireText(orchestrator, `needs: shared-preflight`, `${suite} is not blocked by the shared preflight`);
  requireText(orchestrator, `uses: ./.github/workflows/p2-${suite}-windows.yml`, `${suite} is absent from the Windows orchestrator`);
}
if ((orchestrator.match(/^\s*needs:\s*shared-preflight\s*$/gmu) ?? []).length !== SUITES.length) {
  fail('Windows orchestrator must gate exactly seven x64 suites behind shared preflight');
}
if ((orchestrator.match(/^\s*uses:\s*\.\/\.github\/workflows\/p2-[^\s]+-windows\.yml\s*$/gmu) ?? []).length !== SUITES.length) {
  fail('Windows orchestrator must call exactly seven x64 suite workflows');
}
requireText(sharedPreflight, 'workflow_call:', 'shared preflight must be reusable-only');
if (/^\s{2}(?:push|pull_request|workflow_dispatch):/mu.test(sharedPreflight)) fail('shared preflight has an independent trigger');
requireText(sharedPreflight, 'fail-fast: false', 'shared preflight must preserve both architecture outcomes');
requireText(sharedPreflight, '- windows-2022\n          - windows-11-arm', 'shared preflight x64/ARM64 matrix drifted');
requireText(sharedPreflight, 'uses: ./.github/workflows/p2-windows-reusable.yml', 'shared preflight bypasses the reusable cell owner');
requireText(sharedPreflight, 'suite: shared-preflight', 'shared preflight uses the wrong logical suite');
requireReadOnlyPermissions(sharedPreflight, 2, 'shared preflight permissions drifted');
if (/^\s*strategy:\s*$/mu.test(reusable)) fail('reusable cell owner must not expand an architecture matrix');
requireText(reusable, 'runner:', 'reusable cell owner has no explicit runner input');
requireText(reusable, 'runs-on: ${{ inputs.runner }}', 'reusable cell owner does not honor the explicit runner');
requireReadOnlyPermissions(reusable, 1, 'reusable workflow permissions drifted');
requireText(reusable, 'persist-credentials: false', 'checkout credentials must not persist');
if (reusable.indexOf('- name: Create isolated runner roots') >= reusable.indexOf('- name: Checkout exact event commit')) {
  fail('isolated profile roots must exist before checkout consumes the job environment');
}
const stepsOffset = reusable.indexOf('    steps:');
if (stepsOffset < 0 || reusable.slice(0, stepsOffset).includes('${{ runner.')) {
  fail('runner context must not be evaluated before a runner starts');
}
requireText(reusable, 'retention-days: 1', 'remote receipts must expire after one day');
requireText(reusable, 'if-no-files-found: error', 'missing remote receipt must fail');
requireText(reusable, 'name: p2-${{ inputs.suite }}-${{ runner.arch }}-${{ github.sha }}', 'remote receipt artifact is not bound to the exact event commit');
requireText(reusable, "schema = 'P2_WINDOWS_CELL_OUTCOME_V2'", 'failed Windows cells have no typed nine-cell outcome receipt');
requireText(reusable, "initialize = '${{ steps.initialize.outcome }}'", 'cell outcome omits isolated-root initialization');
requireText(reusable, "toolchain = '${{ steps.toolchain.outcome }}'", 'cell outcome does not bind the failed stage');
requireText(reusable, "preflight = '${{ steps.preflight.outcome }}'", 'cell outcome omits shared preflight');
requireText(reusable, "inputs.suite == 'shared-preflight'", 'reusable cell owner cannot select the shared preflight');
requireText(reusable, 'run check:p2-windows-shared-preflight', 'shared preflight does not use its canonical script owner');
requireText(reusable, 'path: ${{ runner.temp }}/sapilume-cell-evidence', 'cell artifact omits failure evidence');
if ((reusable.match(/^\s*if: always\(\)$/gmu) ?? []).length !== 2) fail('cell outcome and artifact must survive every failed stage');
requireText(reusable, 'scripts/print-node-toolchain-download-contract.mjs', 'exact toolchain download owner is absent');
requireText(reusable, 'scripts/run-locked-pnpm.mjs', 'published pnpm resolver is absent');
requireText(reusable, 'contract.nodeHeaders.url', 'independently authenticated Node headers download is absent');
requireText(reusable, '--node-headers-archive', 'verified Node headers do not reach every native-build owner');
for (const [variable, relativePath] of Object.entries({
  SAPILUME_DATA_DIR: 'sapilume-data',
  CODEX_HOME: 'sapilume-codex',
  CLAUDE_CONFIG_DIR: 'sapilume-claude',
  OPENCODE_CONFIG_DIR: 'sapilume-opencode',
  HERMES_HOME: 'sapilume-hermes',
  CLINE_HOME: 'sapilume-cline',
  OPENCLAW_STATE_DIR: 'sapilume-openclaw',
  OPENCLAW_CONFIG_PATH: 'sapilume-openclaw/openclaw.json',
  USERPROFILE: 'sapilume-user-profile',
  APPDATA: 'sapilume-user-profile/AppData/Roaming',
  LOCALAPPDATA: 'sapilume-user-profile/AppData/Local',
  NPM_CONFIG_USERCONFIG: 'sapilume-user-profile/npmrc',
})) {
  requireText(reusable, `${variable} = Join-Path $env:RUNNER_TEMP '${relativePath}'`, `${variable} escaped runner.temp`);
}
requireText(reusable, '$env:GITHUB_ENV', 'isolated runner environment is not published to later steps');

for (const match of reusable.matchAll(/^\s*uses:\s*([^\s#]+)/gmu)) {
  const action = match[1];
  if (!/^actions\/(?:checkout|upload-artifact)@[a-f0-9]{40}$/u.test(action)) {
    fail(`external action is not an approved immutable SHA: ${action}`);
  }
}
if (
  /pnpm\/action-setup|actions\/setup-node|@(?![a-f0-9]{40}(?:\s|$))/u.test(
    reusable
      .split('\n')
      .filter((line) => line.includes('uses: actions/'))
      .join('\n'),
  )
)
  fail('mutable or duplicate toolchain action remains');

for (const suite of SUITES) {
  const path = `.github/workflows/p2-${suite}-windows.yml`;
  const workflow = read(path);
  requireText(workflow, 'workflow_call:', `${suite} must be reusable-only`);
  if (/^\s{2}(?:push|pull_request|workflow_dispatch):/mu.test(workflow)) fail(`${suite} has an independent trigger`);
  requireText(workflow, 'uses: ./.github/workflows/p2-windows-reusable.yml', `${suite} bypasses the reusable owner`);
  requireText(workflow, `suite: ${suite}`, `${suite} caller is bound to the wrong suite`);
  requireText(workflow, 'runner: windows-2022', `${suite} must run only on the formal-support x64 runner`);
  if (workflow.includes('shared-preflight') || /^\s*strategy:\s*$/mu.test(workflow)) fail(`${suite} repeats the shared preflight or a platform matrix`);
  requireReadOnlyPermissions(workflow, 2, `${suite} permissions drifted`);
  const callerUses = [...workflow.matchAll(/^\s*uses:\s*(\S+)/gmu)].map((match) => match[1]);
  if (callerUses.some((value) => !value.startsWith('./'))) fail(`${suite} caller owns an external action`);
  const paths = [...workflow.matchAll(/^\s*- '([^']+)'\s*$/gmu)].map((match) => match[1]);
  for (const pathPattern of paths) {
    if (!triggerPathExists(pathPattern)) fail(`${suite} trigger references a missing path: ${pathPattern}`);
  }
}

const workflowText = readdirSync(join(root, '.github/workflows'), { encoding: 'utf8' })
  .filter((name) => name.endsWith('.yml'))
  .map((name) => read(`.github/workflows/${name}`))
  .join('\n');
if (/\$\{\{\s*(?:secrets\.|github\.token\b)/u.test(workflowText)) {
  fail('Windows workflows must not consume repository secrets or the ambient token');
}
for (const deleted of DELETED_PATHS) {
  if (workflowText.includes(deleted)) fail(`deleted production path remains in a workflow: ${deleted}`);
}

const gateRuntime = read('scripts/p2-gate-runtime.mjs');
const lockedPnpm = read('scripts/run-locked-pnpm.mjs');
const headers = read('scripts/prepare-node-build-headers.mjs');
const bootstrap = read('scripts/bootstrap-node-toolchain.mjs');
const archives = read('scripts/node-toolchain-archive.mjs');
const gitAttributes = read('.gitattributes');
const nativeHeaders = read('packages/agent-connector-bridge/native/secure_files_common.h');
requireText(gateRuntime, 'prependExecutableDirectory(dirname(nodeExecutable)', 'formal gate PATH is not platform-owned');
requireText(lockedPnpm, 'nodeGypShim(process.platform, nodeExecutable, nodeGypEntrypoint)', 'node-gyp shim is not platform-owned');
requireText(
  lockedPnpm,
  'npm_config_node_gyp: nodeGypNpmConfigPath(process.platform, nodeGypShimPath, nodeGypEntrypoint)',
  'npm_config_node_gyp launch form is not platform-owned',
);
requireText(lockedPnpm, 'network fetch is allowed only for an exact frozen-lockfile install', 'dependency fetch boundary is not exact');
requireText(headers, 'approvedRegularArtifact(requestedArchive, NODE_HEADERS_ARTIFACT, fail)', 'Node headers do not use their independent artifact owner');
requireText(headers, "extractTarSelection(archive, 'z', selected, staging, fail)", 'official Node headers extraction is absent');
requireText(bootstrap, "tarEntries(path, 'z', fail)", 'pnpm archive inspection lost its typed failure owner');
if (archives.split('split(/\\r?\\n/u)').length !== 3) fail('Windows tar CRLF is not normalized by the archive owner');
requireText(gitAttributes, '.node-version text eol=lf', 'Windows checkout may rewrite the exact Node version contract');
if (nativeHeaders.includes('#include <secext.h>')) fail('native bridge directly includes the unused secext implementation header');
if (headers.includes('extractNodeSelection(')) fail('runtime distribution remains a second build-header owner');
const publishOffset = bootstrap.indexOf('renameSync(staging, target)');
const executeOffset = bootstrap.indexOf("checkedCommand(join(target, runtimeRelativePath), ['--version'])");
if (publishOffset < 0 || executeOffset <= publishOffset) fail('Windows staging runtime is executed before atomic publication');
requireText(
  read('scripts/p2-windows-ci-receipt.mjs'),
  'windowsRunnerArchitecture(input.runner) !== process.arch',
  'Windows receipt does not bind runner label to the tested architecture',
);
requireText(
  read('scripts/p2-windows-ci-receipt.mjs'),
  'nodeHeadersArtifactSha256: NODE_HEADERS_ARTIFACT.sha256',
  'Windows receipt omits the verified headers artifact',
);
requireText(read('scripts/p2-windows-ci-receipt.mjs'), "'shared-preflight'", 'Windows receipt rejects the shared preflight cell');

const sharedPreflightScript = read('scripts/p2-windows-shared-preflight.mjs');
for (const command of [
  "['build']",
  "['typecheck']",
  "['build:stable-runtime']",
  "['test:development-executable']",
  "'src/safe-files.test.ts'",
  "'src/windows-desktop.windows-ci.integration.test.ts'",
  "'src/adapters/sqlite/global-schema-current.test.ts'",
  "'src/composition/portable-archive-format.test.ts'",
  "'src/composition/portable-archive-files.test.ts'",
  "'src/composition/installation-lifecycle-store.test.ts'",
  "'src/composition/package-format.test.ts'",
  "'src/composition/package-upgrade-store-contract.test.ts'",
  "'src/composition/doctor.test.ts'",
  "'src/support/diagnostic-registry.test.ts'",
  "'scripts/process-platform-contract.test.mjs'",
  "'scripts/run-locked-pnpm.test.mjs'",
]) {
  requireText(sharedPreflightScript, command, `shared Windows preflight omits ${command}`);
}
const windowsSuiteScript = read('scripts/p2-windows-ci-suite.mjs');
requireText(windowsSuiteScript, "for (const args of [['build'], ...commands])", 'x64 suites do not materialize their isolated build outputs');
if (windowsSuiteScript.includes("['typecheck']") || windowsSuiteScript.includes('check:p2-windows-shared-preflight')) {
  fail('x64 suites repeat shared typecheck or bounded preflight tests');
}

const scripts = packageJson.scripts;
if (scripts['check:p2-windows-shared-preflight'] !== 'node scripts/p2-windows-shared-preflight.mjs') {
  fail('shared Windows preflight script owner is absent');
}
if (scripts['test:performance:p2-platform-reliability'] !== 'node scripts/p2-platform-reliability-gate.mjs performance') {
  fail('platform performance owner is absent');
}
if (scripts['check:p2-platform-reliability'] !== 'node scripts/p2-platform-reliability-gate.mjs test') {
  fail('platform reliability owner is absent');
}
if (scripts['check:p2-06-local'] !== 'node scripts/p2-06-local-gate.mjs') fail('H total gate owner is absent');
const rootPerformance = scripts['test:performance'];
requireText(rootPerformance, 'pnpm test:performance:p2-platform-reliability', 'root performance omits H aggregate');
for (const child of ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']) {
  if (rootPerformance.includes(`test:performance:p2-${child}`)) fail(`root performance duplicates ${child}`);
}
const performanceOwner = read('scripts/p2-platform-reliability-gate.mjs');
for (const child of ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']) {
  requireText(performanceOwner, `p2-${child}-gate.mjs`, `platform performance omits ${child}`);
}
const totalGate = read('scripts/p2-06-local-gate.mjs');
let priorCommandOffset = -1;
for (const command of [
  "['install', '--offline', '--frozen-lockfile']",
  "['build']",
  "['typecheck']",
  "['test']",
  "['test:coverage']",
  "['test:e2e']",
  "['test:performance']",
  "['test:p2-portable']",
  "['test:p2-lifecycle']",
  "['test:p2-restore']",
  "['test:p2-package']",
  "['test:p2-diagnostics']",
  "['check:p2-standing']",
  "['check:p1-global-invariants']",
  "['check:p2-platform-reliability']",
]) {
  const offset = totalGate.indexOf(command);
  if (offset <= priorCommandOffset) fail(`H total gate omits or reorders ${command}`);
  priorCommandOffset = offset;
}

process.stdout.write('P2 platform reliability static check: PASS\n');
