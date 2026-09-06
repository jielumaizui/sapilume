export const WORKFLOW_PLATFORM_MUTATIONS = Object.freeze([
  {
    order: 1,
    mutation: [
      'mutable checkout action',
      '.github/workflows/p2-windows-reusable.yml',
      'actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd',
      'actions/checkout@v6',
    ],
  },
  {
    order: 2,
    mutation: [
      'unsupported ARM64 preflight restored',
      '.github/workflows/p2-windows-shared-preflight.yml',
      '      runner: windows-2022\n',
      '      runner: windows-11-arm\n',
    ],
  },
  {
    order: 3,
    mutation: [
      'orchestrator bypasses shared preflight',
      '.github/workflows/p2-windows-validation.yml',
      'uses: ./.github/workflows/p2-windows-shared-preflight.yml',
      'uses: ./.github/workflows/p2-windows-reusable.yml',
    ],
  },
  {
    order: 4,
    mutation: [
      'x64 suite loses preflight dependency',
      '.github/workflows/p2-windows-validation.yml',
      '  claude-code:\n    needs: shared-preflight',
      '  claude-code:\n    needs: codex',
    ],
  },
  {
    order: 5,
    mutation: [
      'suite restores independent trigger',
      '.github/workflows/p2-claude-code-windows.yml',
      '  workflow_call:\n',
      '  workflow_call:\n  workflow_dispatch:\n',
    ],
  },
  {
    order: 6,
    mutation: ['x64 suite restores ARM64 matrix', '.github/workflows/p2-cline-windows.yml', '      runner: windows-2022\n', '      runner: windows-11-arm\n'],
  },
  {
    order: 14,
    mutation: [
      'shared Windows Office sandbox adverse test omitted',
      'scripts/p2-windows-shared-preflight.mjs',
      "  'src/windows-office-sandbox.windows-ci.integration.test.ts',\n",
      '',
    ],
  },
  {
    order: 15,
    mutation: [
      'shared Windows CLI shim tests regain file concurrency',
      'scripts/p2-windows-shared-preflight.mjs',
      "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_CLI_TESTS)",
      "runtime.checked('--test', ...PLATFORM_CLI_TESTS)",
    ],
  },
  {
    order: 19,
    mutation: ['long receipt retention', '.github/workflows/p2-windows-reusable.yml', 'retention-days: 1', 'retention-days: 30'],
  },
  {
    order: 20,
    mutation: ['write workflow permission', '.github/workflows/p2-windows-reusable.yml', 'permissions:\n  contents: read', 'permissions:\n  contents: write'],
  },
  {
    order: 21,
    mutation: [
      'premature runner context',
      '.github/workflows/p2-windows-reusable.yml',
      "      SAPILUME_ALLOW_WINDOWS_CI: '1'",
      '      SAPILUME_ALLOW_WINDOWS_CI: ${{ runner.temp }}',
    ],
  },
  {
    order: 22,
    mutation: [
      'runner root escape',
      '.github/workflows/p2-windows-reusable.yml',
      "SAPILUME_DATA_DIR = Join-Path $env:RUNNER_TEMP 'sapilume-data'",
      "SAPILUME_DATA_DIR = Join-Path $env:USERPROFILE 'sapilume-data'",
    ],
  },
  {
    order: 23,
    mutation: [
      'Windows temporary root escape',
      '.github/workflows/p2-windows-reusable.yml',
      "TEMP = Join-Path $env:RUNNER_TEMP 'sapilume-temp'",
      "TEMP = Join-Path $env:USERPROFILE 'sapilume-temp'",
    ],
  },
  {
    order: 24,
    mutation: [
      'stable launcher rejoins parallel Core smoke',
      'scripts/p2-windows-shared-preflight.mjs',
      "const CORE_SERIAL_TESTS = ['src/composition/stable-launcher-bundle.integration.test.ts'];",
      'const CORE_SERIAL_TESTS = [];',
    ],
  },
  {
    order: 25,
    mutation: [
      'runner environment publication omitted',
      '.github/workflows/p2-windows-reusable.yml',
      '            "$($entry.Key)=$($entry.Value)" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append\n',
      '',
    ],
  },
  {
    order: 26,
    mutation: [
      'repository secret reference',
      '.github/workflows/p2-windows-reusable.yml',
      "      SAPILUME_ALLOW_WINDOWS_CI: '1'",
      '      SAPILUME_ALLOW_WINDOWS_CI: ${{ secrets.SAPILUME_CI }}',
    ],
  },
  {
    order: 27,
    mutation: [
      'cross-commit receipt artifact',
      '.github/workflows/p2-windows-reusable.yml',
      'name: p2-${{ inputs.suite }}-${{ runner.arch }}-${{ github.sha }}',
      'name: p2-${{ inputs.suite }}-${{ runner.arch }}-${{ github.ref }}',
    ],
  },
  {
    order: 28,
    mutation: [
      'failed cell outcome omitted',
      '.github/workflows/p2-windows-reusable.yml',
      "            schema = 'P2_WINDOWS_CELL_OUTCOME_V3'",
      "            schema = 'P2_WINDOWS_CELL_PASS_ONLY_V3'",
    ],
  },
  {
    order: 29,
    mutation: [
      'failed initialization outcome omitted',
      '.github/workflows/p2-windows-reusable.yml',
      "            initialize = '${{ steps.initialize.outcome }}'",
      "            initialize = 'success'",
    ],
  },
  {
    order: 30,
    mutation: [
      'failed cell artifact skipped',
      '.github/workflows/p2-windows-reusable.yml',
      '      - name: Upload immutable short-lived receipt\n        if: always()',
      '      - name: Upload immutable short-lived receipt',
    ],
  },
  {
    order: 34,
    mutation: [
      'independent Node headers download omitted',
      '.github/workflows/p2-windows-reusable.yml',
      '          Invoke-WebRequest -Uri $contract.nodeHeaders.url -OutFile $nodeHeadersArchive ' +
        '-ConnectionTimeoutSeconds $downloadConnectionTimeoutSeconds ' +
        '-OperationTimeoutSeconds $downloadOperationTimeoutSeconds\n',
      '',
    ],
  },
  {
    order: 35,
    mutation: [
      'independent Node import library download omitted',
      '.github/workflows/p2-windows-reusable.yml',
      '          Invoke-WebRequest -Uri $contract.nodeImportLibrary.url -OutFile $nodeImportLibrary ' +
        '-ConnectionTimeoutSeconds $downloadConnectionTimeoutSeconds ' +
        '-OperationTimeoutSeconds $downloadOperationTimeoutSeconds\n',
      '',
    ],
  },
  {
    order: 36,
    mutation: [
      'deleted workflow trigger',
      '.github/workflows/p2-windows-validation.yml',
      "      - 'apps/**'",
      "      - 'apps/core/src/composition/installer.ts'",
    ],
  },
  {
    order: 57,
    mutation: [
      'Windows suite receives a pnpm option delimiter',
      '.github/workflows/p2-windows-reusable.yml',
      "'--', 'run', 'check:p2-windows-ci', '${{ inputs.suite }}'",
      "'--', 'run', 'check:p2-windows-ci', '--', '${{ inputs.suite }}'",
    ],
  },
  {
    order: 85,
    mutation: [
      'Windows owner-focused smoke denominator omitted',
      'scripts/p2-windows-shared-preflight.mjs',
      "  'src/composition/fs-target-discipline.test.ts',\n",
      '',
    ],
  },
  {
    order: 86,
    mutation: [
      'Windows checkpoint smoke denominator omitted',
      'scripts/p2-windows-shared-preflight.mjs',
      [
        "  'src/adapters/sqlite/database-checkpoint-process.test.ts',",
        "  'src/adapters/sqlite/database-checkpoint-process-failure.test.ts',",
        "  'src/adapters/sqlite/database-checkpoint-publication.test.ts',",
        '',
      ].join('\n'),
      '',
    ],
  },
  {
    order: 87,
    mutation: [
      'Windows lifecycle owner smoke denominator omitted',
      'scripts/p2-windows-shared-preflight.mjs',
      "  'src/composition/core-stack-lifecycle.test.ts',\n",
      '',
    ],
  },
  {
    order: 88,
    mutation: [
      'Windows SQLite owner-family smoke denominator omitted',
      'scripts/p2-windows-shared-preflight.mjs',
      [
        "  'src/adapters/sqlite/database-backup.test.ts',",
        "  'src/adapters/sqlite/database-backup-process.test.ts',",
        "  'src/adapters/sqlite/database-child-process-entry-lifecycle.test.ts',",
        "  'src/adapters/sqlite/database-child-process-supervisor.test.ts',",
        '',
      ].join('\n'),
      '',
    ],
  },
  {
    order: 146,
    mutation: [
      'Windows checkout regains CRLF conversion',
      '.github/workflows/p2-windows-reusable.yml',
      '          git config --file $environment.GIT_CONFIG_GLOBAL core.autocrlf false\n',
      '',
    ],
  },
  {
    order: 147,
    mutation: [
      'mutable receipt upload action',
      '.github/workflows/p2-windows-reusable.yml',
      'actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a',
      'actions/upload-artifact@v7',
    ],
  },
  {
    order: 148,
    mutation: [
      'Windows checkout Git config loses its isolated file owner',
      '.github/workflows/p2-windows-reusable.yml',
      "            GIT_CONFIG_GLOBAL = Join-Path $env:RUNNER_TEMP 'sapilume-user-profile/gitconfig'\n",
      '',
    ],
  },
  {
    order: 149,
    mutation: [
      'Windows Codex suite accepts a missing explicit test filter',
      'scripts/p2-windows-ci-contract.mjs',
      "      'src/adapters/codex/codex-platform-policy.test.ts',",
      "      'src/adapters/codex/renamed-codex-platform-policy.test.ts',",
    ],
  },
  {
    order: 150,
    mutation: [
      'Windows Codex suite accepts a duplicated explicit test filter',
      'scripts/p2-windows-ci-contract.mjs',
      "      'src/adapters/codex/codex-platform-policy.test.ts',",
      "      'src/adapters/codex/codex-platform-policy.test.ts',\n      'src/adapters/codex/codex-platform-policy.test.ts',",
    ],
  },
  {
    order: 151,
    mutation: [
      'Windows suite dispatch omits the resolved test-filter receipt',
      'scripts/p2-windows-ci-suite.mjs',
      "writeWindowsCiSuiteTestFilterReceipt(suite, commands, fail, join(runnerTemp, 'sapilume-cell-evidence'));",
      'void commands;',
    ],
  },
  {
    order: 152,
    mutation: [
      'Windows formal receipt stops verifying the dispatched test-filter denominator',
      'scripts/p2-windows-ci-receipt.mjs',
      'verifyWindowsCiSuiteTestFilterReceipt(input.suite, WINDOWS_CI_SUITE_COMMANDS[input.suite], fail, input.processOwnerEvidenceDirectory)',
      'bypassWindowsCiSuiteTestFilterReceipt(input.suite, WINDOWS_CI_SUITE_COMMANDS[input.suite], fail, input.processOwnerEvidenceDirectory)',
    ],
  },
  {
    order: 153,
    mutation: [
      'Windows suite dispatch accepts an untracked explicit test filter',
      'scripts/p2-windows-ci-contract.mjs',
      'if (requireTracked && files.length > 0)',
      'if (false && files.length > 0)',
    ],
  },
  {
    order: 197,
    mutation: [
      'Windows cell job envelope regresses below its bounded stage denominator',
      '.github/workflows/p2-windows-reusable.yml',
      '    timeout-minutes: 140',
      '    timeout-minutes: 120',
    ],
  },
  {
    order: 198,
    mutation: [
      'Windows toolchain download loses its bounded operation deadline',
      '.github/workflows/p2-windows-reusable.yml',
      '          $downloadOperationTimeoutSeconds = 300',
      '          $downloadOperationTimeoutSeconds = 0',
    ],
  },
]);
