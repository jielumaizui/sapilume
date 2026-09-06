import {
  assertWindowsCiContract,
  WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS,
  WINDOWS_CI_PROCESS_STAGE_MANIFEST,
  WINDOWS_CI_SUITES,
} from '../p2-windows-ci-contract.mjs';
import { RETIRED_WINDOWS_OWNER_PATHS, requireReadOnlyWorkflowPermissions, workflowTriggerPathExists } from '../p2-windows-workflow-contract-support.mjs';

export function checkPlatformWorkflowContract(context) {
  const { exists, fail, listDirectory, read, requireCount, requireText, root } = context;
  const suites = WINDOWS_CI_SUITES;
  for (const path of ['.github/workflows/p2-windows-validation.yml', '.github/workflows/p2-windows-shared-preflight.yml']) {
    if (!exists(path)) fail(`Windows eight-cell workflow is missing: ${path}`);
  }
  const orchestrator = read('.github/workflows/p2-windows-validation.yml');
  const sharedPreflight = read('.github/workflows/p2-windows-shared-preflight.yml');
  const reusable = read('.github/workflows/p2-windows-reusable.yml');
  const developmentExecutableTest = read('scripts/build-development-executable-generation.test.mjs');
  assertWindowsCiContract(fail);

  requireText(
    developmentExecutableTest,
    "const stage = (value) => process.stderr.write('SAPILUME_DEVELOPMENT_SMOKE_STAGE:' + value + '\\\\n');",
    'Windows development smoke stage diagnostics are absent',
  );
  requireText(orchestrator, 'workflow_dispatch:', 'Windows orchestrator has no manual trigger');
  requireText(orchestrator, 'push:', 'Windows orchestrator has no publication trigger');
  const orchestratorPaths = [...orchestrator.matchAll(/^\s*- '([^']+)'\s*$/gmu)].map((match) => match[1]);
  for (const pathPattern of [
    '.github/workflows/p2-*-windows.yml',
    '.github/workflows/p2-windows-*.yml',
    'apps/**',
    'db/global-migrations/**',
    'integrations/**',
    'packages/**',
    'scripts/**',
    'tests/**',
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
  ]) {
    if (!orchestratorPaths.includes(pathPattern)) fail(`Windows orchestrator omits a consumed push input: ${pathPattern}`);
    if (!workflowTriggerPathExists(root, pathPattern)) fail(`Windows orchestrator trigger references a missing path: ${pathPattern}`);
  }
  requireReadOnlyWorkflowPermissions(orchestrator, 9, 'Windows orchestrator permissions drifted', fail);
  requireText(orchestrator, 'uses: ./.github/workflows/p2-windows-shared-preflight.yml', 'Windows orchestrator bypasses the shared preflight owner');
  for (const suite of suites) {
    requireText(orchestrator, 'needs: shared-preflight', `${suite} is not blocked by the shared preflight`);
    requireText(orchestrator, `uses: ./.github/workflows/p2-${suite}-windows.yml`, `${suite} is absent from the Windows orchestrator`);
  }
  if ((orchestrator.match(/^\s*needs:\s*shared-preflight\s*$/gmu) ?? []).length !== suites.length) {
    fail('Windows orchestrator must gate exactly seven x64 suites behind shared preflight');
  }
  if ((orchestrator.match(/^\s*uses:\s*\.\/\.github\/workflows\/p2-[^\s]+-windows\.yml\s*$/gmu) ?? []).length !== suites.length) {
    fail('Windows orchestrator must call exactly seven x64 suite workflows');
  }
  requireText(sharedPreflight, 'workflow_call:', 'shared preflight must be reusable-only');
  if (/^\s{2}(?:push|pull_request|workflow_dispatch):/mu.test(sharedPreflight)) fail('shared preflight has an independent trigger');
  if (/^\s*strategy:\s*$/mu.test(sharedPreflight)) fail('x64-only shared preflight must not expand a platform matrix');
  requireText(sharedPreflight, 'runner: windows-2022', 'shared preflight must use only the formal-support x64 runner');
  if (sharedPreflight.includes('windows-11-arm')) fail('unsupported Windows ARM64 runner returned to the active preflight');
  requireText(sharedPreflight, 'uses: ./.github/workflows/p2-windows-reusable.yml', 'shared preflight bypasses the reusable cell owner');
  requireText(sharedPreflight, 'suite: shared-preflight', 'shared preflight uses the wrong logical suite');
  requireReadOnlyWorkflowPermissions(sharedPreflight, 2, 'shared preflight permissions drifted', fail);
  if (/^\s*strategy:\s*$/mu.test(reusable)) fail('reusable cell owner must not expand an architecture matrix');
  requireText(reusable, 'runner:', 'reusable cell owner has no explicit runner input');
  requireText(reusable, 'runs-on: ${{ inputs.runner }}', 'reusable cell owner does not honor the explicit runner');
  requireReadOnlyWorkflowPermissions(reusable, 1, 'reusable workflow permissions drifted', fail);
  requireText(reusable, 'persist-credentials: false', 'checkout credentials must not persist');
  const jobTimeoutMinutes = Number(reusable.match(/^\s*timeout-minutes:\s*(\d+)\s*$/mu)?.[1]);
  const longestManagedStages = Math.max(
    ...Object.values(WINDOWS_CI_PROCESS_STAGE_MANIFEST).map((stages) => stages.reduce((sum, stage) => sum + WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS[stage], 0)),
  );
  const downloadOperationTimeoutSeconds = 300;
  const bootstrapAndCheckoutAllowanceMilliseconds = 15 * 60_000;
  const finalizationAllowanceMilliseconds = 20 * 60_000;
  const hardEnvelopeMarginMilliseconds = 5 * 60_000;
  if (
    !Number.isSafeInteger(jobTimeoutMinutes) ||
    jobTimeoutMinutes * 60_000 <
      longestManagedStages +
        4 * downloadOperationTimeoutSeconds * 1_000 +
        bootstrapAndCheckoutAllowanceMilliseconds +
        finalizationAllowanceMilliseconds +
        hardEnvelopeMarginMilliseconds
  ) {
    fail('Windows cell job deadline cannot cover managed stages, bounded downloads and finalization');
  }
  requireText(reusable, '$downloadConnectionTimeoutSeconds = 30', 'Windows toolchain downloads have no bounded connection deadline');
  requireText(reusable, '$downloadOperationTimeoutSeconds = 300', 'Windows toolchain downloads have no bounded operation deadline');
  requireCount(
    reusable,
    '-ConnectionTimeoutSeconds $downloadConnectionTimeoutSeconds -OperationTimeoutSeconds $downloadOperationTimeoutSeconds',
    4,
    'every Windows toolchain download must use the canonical bounded deadlines',
  );
  const gitConfigFileOwner = "            GIT_CONFIG_GLOBAL = Join-Path $env:RUNNER_TEMP 'sapilume-user-profile/gitconfig'";
  const lineEndingPolicy = '          git config --file $environment.GIT_CONFIG_GLOBAL core.autocrlf false';
  const initializeOffset = reusable.indexOf('- name: Create isolated runner roots');
  const gitConfigFileOwnerOffset = reusable.indexOf(gitConfigFileOwner);
  const lineEndingPolicyOffset = reusable.indexOf(lineEndingPolicy);
  const checkoutOffset = reusable.indexOf('- name: Checkout exact event commit');
  requireCount(reusable, gitConfigFileOwner, 1, 'Windows checkout must have one isolated global Git config owner');
  requireCount(reusable, lineEndingPolicy, 1, 'Windows checkout must have one LF policy owner');
  if (
    initializeOffset < 0 ||
    gitConfigFileOwnerOffset <= initializeOffset ||
    lineEndingPolicyOffset <= gitConfigFileOwnerOffset ||
    checkoutOffset <= lineEndingPolicyOffset
  ) {
    fail('isolated profile roots and the LF policy must exist before checkout consumes the job environment');
  }
  const stepsOffset = reusable.indexOf('    steps:');
  if (stepsOffset < 0 || reusable.slice(0, stepsOffset).includes('${{ runner.')) {
    fail('runner context must not be evaluated before a runner starts');
  }
  requireText(reusable, 'retention-days: 1', 'remote receipts must expire after one day');
  requireText(reusable, 'if-no-files-found: error', 'missing remote receipt must fail');
  requireText(reusable, 'name: p2-${{ inputs.suite }}-${{ runner.arch }}-${{ github.sha }}', 'remote receipt artifact is not bound to the exact event commit');
  requireText(reusable, "schema = 'P2_WINDOWS_CELL_OUTCOME_V3'", 'failed Windows cells have no typed eight-cell outcome receipt');
  if (reusable.includes("'ARM64' { 'arm64' }")) fail('reusable Windows owner still accepts unsupported ARM64 runners');
  requireText(reusable, "initialize = '${{ steps.initialize.outcome }}'", 'cell outcome omits isolated-root initialization');
  requireText(reusable, "toolchain = '${{ steps.toolchain.outcome }}'", 'cell outcome does not bind the failed stage');
  requireText(reusable, "preflight = '${{ steps.preflight.outcome }}'", 'cell outcome omits shared preflight');
  requireText(reusable, "cleanup = '${{ steps.cleanup.outcome }}'", 'cell outcome omits Job Object cleanup');
  requireText(reusable, "receipt = '${{ steps.receipt.outcome }}'", 'cell outcome omits formal receipt publication');
  requireText(reusable, 'failureStage = $failed', 'cell outcome does not identify the first failed required stage');
  requireText(reusable, "inputs.suite == 'shared-preflight'", 'reusable cell owner cannot select the shared preflight');
  requireText(reusable, "'--', 'run', 'check:p2-windows-shared-preflight'", 'shared preflight does not use its canonical script owner');
  requireText(reusable, 'scripts/p2-windows-cell-process-finalizer.mjs', 'Windows cell receipt is not gated by the Job Object finalizer');
  requireText(reusable, "--process-cleanup-receipt '${{ steps.cleanup.outputs.path }}'", 'Windows receipt does not consume the process cleanup proof');
  requireText(reusable, '--process-owner-evidence-directory', 'Windows receipt does not bind the per-stage process-owner evidence');
  requireText(reusable, 'path: ${{ runner.temp }}/sapilume-cell-evidence', 'cell artifact omits failure evidence');
  if ((reusable.match(/^\s*if: always\(\)$/gmu) ?? []).length !== 3) fail('cleanup, cell outcome and artifact must survive every failed stage');
  requireText(reusable, 'scripts/print-node-toolchain-download-contract.mjs', 'exact toolchain download owner is absent');
  requireText(reusable, 'scripts/run-locked-pnpm.mjs', 'published pnpm resolver is absent');
  requireText(reusable, 'contract.nodeHeaders.url', 'independently authenticated Node headers download is absent');
  requireText(reusable, 'contract.nodeImportLibrary.url', 'independently authenticated Node import library download is absent');
  requireText(reusable, '--node-headers-archive', 'verified Node headers do not reach every native-build owner');
  if ((reusable.match(/--node-import-library/gmu) ?? []).length !== 6) {
    fail('verified Node import library must reach install, preflight, browser, Agent install, suite, and receipt owners');
  }
  for (const [variable, relativePath] of Object.entries({
    SAPILUME_DATA_DIR: 'sapilume-data',
    CODEX_HOME: 'sapilume-codex',
    CLAUDE_CONFIG_DIR: 'sapilume-claude',
    OPENCODE_CONFIG_DIR: 'sapilume-opencode',
    HERMES_HOME: 'sapilume-hermes',
    CLINE_HOME: 'sapilume-cline',
    OPENCLAW_STATE_DIR: 'sapilume-openclaw',
    OPENCLAW_CONFIG_PATH: 'sapilume-openclaw/openclaw.json',
    GIT_CONFIG_GLOBAL: 'sapilume-user-profile/gitconfig',
    USERPROFILE: 'sapilume-user-profile',
    APPDATA: 'sapilume-user-profile/AppData/Roaming',
    LOCALAPPDATA: 'sapilume-user-profile/AppData/Local',
    NPM_CONFIG_USERCONFIG: 'sapilume-user-profile/npmrc',
    TEMP: 'sapilume-temp',
    TMP: 'sapilume-temp',
  })) {
    requireText(reusable, `${variable} = Join-Path $env:RUNNER_TEMP '${relativePath}'`, `${variable} escaped runner.temp`);
  }
  requireText(reusable, '$env:GITHUB_ENV', 'isolated runner environment is not published to later steps');

  const windowsSharedPreflight = read('scripts/p2-windows-shared-preflight.mjs');
  requireText(
    windowsSharedPreflight,
    "const CORE_SERIAL_TESTS = ['src/composition/stable-launcher-bundle.integration.test.ts'];",
    'stable launcher integration lost its isolated Core preflight denominator',
  );
  requireText(
    windowsSharedPreflight,
    "['--filter', '@sapilume/core', 'exec', 'vitest', 'run', ...CORE_SERIAL_TESTS]",
    'stable launcher integration again contends with the parallel Core smoke set',
  );
  if (
    windowsSharedPreflight
      .slice(windowsSharedPreflight.indexOf('const CORE_SMOKE_TESTS'), windowsSharedPreflight.indexOf('const CORE_SERIAL_TESTS'))
      .includes('stable-launcher-bundle')
  ) {
    fail('stable launcher integration remains in the parallel Core smoke set');
  }
  const externalActions = [...reusable.matchAll(/^\s*uses:\s*([^\s#]+)/gmu)].map((match) => match[1]);
  const approvedActions = ['actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd', 'actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a'];
  if (externalActions.length !== approvedActions.length || externalActions.some((action, index) => action !== approvedActions[index])) {
    fail('external action inventory is not the exact approved immutable pair');
  }
  for (const suite of suites) {
    const path = `.github/workflows/p2-${suite}-windows.yml`;
    const workflow = read(path);
    requireText(workflow, 'workflow_call:', `${suite} must be reusable-only`);
    if (/^\s{2}(?:push|pull_request|workflow_dispatch):/mu.test(workflow)) fail(`${suite} has an independent trigger`);
    requireText(workflow, 'uses: ./.github/workflows/p2-windows-reusable.yml', `${suite} bypasses the reusable owner`);
    requireText(workflow, `suite: ${suite}`, `${suite} caller is bound to the wrong suite`);
    requireText(workflow, 'runner: windows-2022', `${suite} must run only on the formal-support x64 runner`);
    if (workflow.includes('shared-preflight') || /^\s*strategy:\s*$/mu.test(workflow)) fail(`${suite} repeats the shared preflight or a platform matrix`);
    requireReadOnlyWorkflowPermissions(workflow, 2, `${suite} permissions drifted`, fail);
    const callerUses = [...workflow.matchAll(/^\s*uses:\s*(\S+)/gmu)].map((match) => match[1]);
    if (callerUses.some((value) => !value.startsWith('./'))) fail(`${suite} caller owns an external action`);
    const paths = [...workflow.matchAll(/^\s*- '([^']+)'\s*$/gmu)].map((match) => match[1]);
    for (const pathPattern of paths) {
      if (!workflowTriggerPathExists(root, pathPattern)) fail(`${suite} trigger references a missing path: ${pathPattern}`);
    }
  }
  const workflowText = listDirectory('.github/workflows')
    .filter((name) => name.endsWith('.yml'))
    .map((name) => read(`.github/workflows/${name}`))
    .join('\n');
  if (/\$\{\{\s*(?:secrets\.|github\.token\b)/u.test(workflowText)) {
    fail('Windows workflows must not consume repository secrets or the ambient token');
  }
  for (const deleted of RETIRED_WINDOWS_OWNER_PATHS) {
    if (workflowText.includes(deleted)) fail(`deleted production path remains in a workflow: ${deleted}`);
  }
}
