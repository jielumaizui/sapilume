import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import { WINDOWS_PHASE2_MUTATIONS } from './check-p2-windows-phase2-mutations.mjs';

const SOURCE_ROOT = resolve(import.meta.dirname, '..');

function windowsOwnerOnlyConsumer(name, ownerCheck) {
  return [
    `bool ${name}(napi_env env, HANDLE file, const std::string& path) {`,
    '  std::vector<BYTE> user;',
    '  std::vector<BYTE> system;',
    '  std::vector<BYTE> administrators;',
    `  if (!${ownerCheck})`,
  ].join('\n');
}

const SECURITY_CONTEXT_OWNER_CHECK = ['current_security_context_owns_windows_path(', 'env, file, path, &user, &system, &administrators)'].join('');
const TOKEN_USER_OWNER_CHECK = 'current_windows_user_sid(env, path, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", &user)';
const VERIFY_SECURITY_CONTEXT_OWNER = windowsOwnerOnlyConsumer('verify_windows_owner_only_dacl', SECURITY_CONTEXT_OWNER_CHECK);
const VERIFY_TOKEN_USER_OWNER = windowsOwnerOnlyConsumer('verify_windows_owner_only_dacl', TOKEN_USER_OWNER_CHECK);
const SEAL_SECURITY_CONTEXT_OWNER = windowsOwnerOnlyConsumer('seal_windows_owner_only_dacl', SECURITY_CONTEXT_OWNER_CHECK);
const SEAL_TOKEN_USER_OWNER = windowsOwnerOnlyConsumer('seal_windows_owner_only_dacl', TOKEN_USER_OWNER_CHECK);

const MUTATIONS = [
  ['mutable checkout action', '.github/workflows/p2-windows-reusable.yml', 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262', 'actions/checkout@v4'],
  [
    'unsupported ARM64 preflight restored',
    '.github/workflows/p2-windows-shared-preflight.yml',
    '      runner: windows-2022\n',
    '      runner: windows-11-arm\n',
  ],
  [
    'orchestrator bypasses shared preflight',
    '.github/workflows/p2-windows-validation.yml',
    'uses: ./.github/workflows/p2-windows-shared-preflight.yml',
    'uses: ./.github/workflows/p2-windows-reusable.yml',
  ],
  [
    'x64 suite loses preflight dependency',
    '.github/workflows/p2-windows-validation.yml',
    '  claude-code:\n    needs: shared-preflight',
    '  claude-code:\n    needs: codex',
  ],
  ['suite restores independent trigger', '.github/workflows/p2-claude-code-windows.yml', '  workflow_call:\n', '  workflow_call:\n  workflow_dispatch:\n'],
  ['x64 suite restores ARM64 matrix', '.github/workflows/p2-cline-windows.yml', '      runner: windows-2022\n', '      runner: windows-11-arm\n'],
  ['Windows cold-start budget removed', 'scripts/build-development-executable-generation.test.mjs', "process.platform === 'win32' ? 60_000 : 25_000", '25_000'],
  [
    'Windows smoke stage diagnostics removed',
    'scripts/build-development-executable-generation.test.mjs',
    "const stage = (value) => process.stderr.write('SAPILUME_DEVELOPMENT_SMOKE_STAGE:' + value + '\\\\n');",
    "const stage = (value) => process.stderr.write('SAPILUME_DEVELOPMENT_SMOKE_EVENT:' + value + '\\\\n');",
  ],
  [
    'stable launcher atomic replacement regains remove then create',
    'apps/core/src/composition/package-upgrade-activation.ts',
    '  replaceOwnerOnlyUtf8RegularFileNoFollow(stored.path, target.content);\n',
    '  removeUtf8RegularFileIfExact(stored.path, current.content);\n  createUtf8RegularFileIfMissingOrExact(stored.path, target.content);\n',
  ],
  [
    'Windows stable replacement publishes before owner-only sealing',
    'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
    '  if (owner_only && !seal_windows_owner_only_dacl(env, file.get(), path)) {\n',
    '  if (false) {\n',
  ],
  [
    'Windows stable replacement drops the DACL control rights from its temporary handle',
    'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
    'FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE | security_access',
    'FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE',
  ],
  [
    'Windows stale lock regains process.kill liveness fallback',
    'apps/core/src/composition/process-directory-lock.ts',
    [
      "  if (process.platform === 'win32') {",
      '    const identity = systemProcessIdentity(owner.pid, durability);',
      '    return identity !== null && identity === owner.processIdentity;',
      '  }',
      '',
    ].join('\n'),
    '',
  ],
  [
    'x64 suite repeats shared typecheck',
    'scripts/p2-windows-ci-suite.mjs',
    "for (const args of [['build'], ...commands])",
    "for (const args of [['build'], ['typecheck'], ...commands])",
  ],
  [
    'shared Windows CLI shim preflight omitted',
    'scripts/p2-windows-shared-preflight.mjs',
    "'scripts/install-p2-windows-agent.test.mjs'",
    "'scripts/run-locked-pnpm.test.mjs'",
  ],
  ['shared Windows source-quality gate omitted', 'scripts/p2-windows-shared-preflight.mjs', "  ['check:source-quality'],\n", ''],
  [
    'shared Windows CLI shim tests regain file concurrency',
    'scripts/p2-windows-shared-preflight.mjs',
    "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_CLI_TESTS)",
    "runtime.checked('--test', ...PLATFORM_CLI_TESTS)",
  ],
  ['long receipt retention', '.github/workflows/p2-windows-reusable.yml', 'retention-days: 1', 'retention-days: 30'],
  ['write workflow permission', '.github/workflows/p2-windows-reusable.yml', 'permissions:\n  contents: read', 'permissions:\n  contents: write'],
  [
    'premature runner context',
    '.github/workflows/p2-windows-reusable.yml',
    "      SAPILUME_ALLOW_WINDOWS_CI: '1'",
    '      SAPILUME_ALLOW_WINDOWS_CI: ${{ runner.temp }}',
  ],
  [
    'runner root escape',
    '.github/workflows/p2-windows-reusable.yml',
    "SAPILUME_DATA_DIR = Join-Path $env:RUNNER_TEMP 'sapilume-data'",
    "SAPILUME_DATA_DIR = Join-Path $env:USERPROFILE 'sapilume-data'",
  ],
  [
    'Windows temporary root escape',
    '.github/workflows/p2-windows-reusable.yml',
    "TEMP = Join-Path $env:RUNNER_TEMP 'sapilume-temp'",
    "TEMP = Join-Path $env:USERPROFILE 'sapilume-temp'",
  ],
  [
    'stable launcher rejoins parallel Core smoke',
    'scripts/p2-windows-shared-preflight.mjs',
    "const CORE_SERIAL_TESTS = ['src/composition/stable-launcher-bundle.integration.test.ts'];",
    'const CORE_SERIAL_TESTS = [];',
  ],
  [
    'runner environment publication omitted',
    '.github/workflows/p2-windows-reusable.yml',
    '            "$($entry.Key)=$($entry.Value)" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append\n',
    '',
  ],
  [
    'repository secret reference',
    '.github/workflows/p2-windows-reusable.yml',
    "      SAPILUME_ALLOW_WINDOWS_CI: '1'",
    '      SAPILUME_ALLOW_WINDOWS_CI: ${{ secrets.SAPILUME_CI }}',
  ],
  [
    'cross-commit receipt artifact',
    '.github/workflows/p2-windows-reusable.yml',
    'name: p2-${{ inputs.suite }}-${{ runner.arch }}-${{ github.sha }}',
    'name: p2-${{ inputs.suite }}-${{ runner.arch }}-${{ github.ref }}',
  ],
  [
    'failed cell outcome omitted',
    '.github/workflows/p2-windows-reusable.yml',
    "            schema = 'P2_WINDOWS_CELL_OUTCOME_V2'",
    "            schema = 'P2_WINDOWS_CELL_PASS_ONLY_V2'",
  ],
  [
    'failed initialization outcome omitted',
    '.github/workflows/p2-windows-reusable.yml',
    "            initialize = '${{ steps.initialize.outcome }}'",
    "            initialize = 'success'",
  ],
  [
    'failed cell artifact skipped',
    '.github/workflows/p2-windows-reusable.yml',
    '      - name: Upload immutable short-lived receipt\n        if: always()',
    '      - name: Upload immutable short-lived receipt',
  ],
  ['pnpm archive failure owner omitted', 'scripts/bootstrap-node-toolchain.mjs', "tarEntries(path, 'z', fail)", "tarEntries(path, 'z')"],
  [
    'Windows tar CRLF normalization omitted',
    'scripts/node-toolchain-archive.mjs',
    'const names = namesOutput.trimEnd().split(/\\r?\\n/u);',
    "const names = namesOutput.trimEnd().split('\\n');",
  ],
  ['exact Node version checkout owner omitted', '.gitattributes', '.node-version text eol=lf', '.node-version text'],
  [
    'independent Node headers download omitted',
    '.github/workflows/p2-windows-reusable.yml',
    '          Invoke-WebRequest -Uri $contract.nodeHeaders.url -OutFile $nodeHeadersArchive\n',
    '',
  ],
  [
    'independent Node import library download omitted',
    '.github/workflows/p2-windows-reusable.yml',
    '          Invoke-WebRequest -Uri $contract.nodeImportLibrary.url -OutFile $nodeImportLibrary\n',
    '',
  ],
  ['deleted workflow trigger', '.github/workflows/p2-windows-validation.yml', "      - 'apps/**'", "      - 'apps/core/src/composition/installer.ts'"],
  [
    'POSIX PATH on Windows',
    'scripts/p2-gate-runtime.mjs',
    "prependExecutableDirectory(dirname(nodeExecutable), process.env.PATH ?? '')",
    "`${dirname(nodeExecutable)}:${process.env.PATH ?? ''}`",
  ],
  [
    'runtime distribution reused as build-header owner',
    'scripts/prepare-node-build-headers.mjs',
    'approvedRegularArtifact(requestedArchive, NODE_HEADERS_ARTIFACT, fail)',
    'approvedRegularArtifact(requestedArchive, nodeArtifactFor(process.platform, process.arch), fail)',
  ],
  [
    'npm config launch form bypasses platform owner',
    'scripts/run-locked-pnpm.mjs',
    'npm_config_node_gyp: nodeGypNpmConfigPath(process.platform, nodeGypShimPath, nodeGypEntrypoint)',
    'npm_config_node_gyp: nodeGypShimPath',
  ],
  ['macOS-real plan authorization omitted', 'scripts/run-macos-real-tests.mjs', '  authorizeMacosRealExecution(plan, command.digest, process.env);\n', ''],
  ['macOS-real exact SHA attestation omitted', 'scripts/run-macos-real-tests.mjs', '  assertExactRepository(plan);\n', ''],
  [
    'macOS-real root loses exclusive creation',
    'scripts/run-macos-real-tests.mjs',
    'mkdirSync(plan.tempRoot, { recursive: false, mode: 0o700 })',
    'mkdirSync(plan.tempRoot, { recursive: true, mode: 0o700 })',
  ],
  [
    'macOS-real child bypasses reviewed executable',
    'scripts/run-macos-real-tests.mjs',
    'child = spawn(plan.childProcess.executable, plan.childProcess.arguments',
    "child = spawn('pnpm', plan.childProcess.arguments",
  ],
  ['macOS-real contract test omitted', 'package.json', ' scripts/macos-real-scope.test.mjs', ''],
  [
    'macOS native Keychain create owner omitted',
    'packages/agent-connector-bridge/native/secure_files_macos_credentials.cc',
    'SecKeychainItemCreateFromContent(',
    'SecKeychainFindGenericPassword(',
  ],
  [
    'macOS native Keychain trusted-caller stop omitted',
    'packages/agent-connector-bridge/native/secure_files_macos_credentials.cc',
    'MACOS_KEYCHAIN_ACCESS_REPAIR_REQUIRES_TRUSTED_CALLER',
    'MACOS_KEYCHAIN_ACCESS_FAILED',
  ],
  [
    'Darwin reboot device observation treated as persistent identity',
    'apps/core/src/composition/root-identity-v1.ts',
    "left.platform === 'darwin' || left.deviceIdDecimal === right.deviceIdDecimal",
    'left.deviceIdDecimal === right.deviceIdDecimal',
  ],
  [
    'production repair durable resume omitted',
    'apps/core/src/composition/production-installation-lifecycle.ts',
    "    if (current?.coordinatorPayload.currentOperation?.kind === 'REPAIR') {\n",
    '',
  ],
  [
    'descendant pnpm resolver omitted',
    'scripts/run-locked-pnpm.mjs',
    '  const lockedPnpmShim = pnpmShim(process.platform, nodeExecutable, pnpmEntrypoint);\n',
    '',
  ],
  [
    'verified Agent package boundary omitted',
    'scripts/run-locked-pnpm.mjs',
    'verified Agent package fetch is allowed only for one exact global archive install',
    'Agent package fetch is allowed',
  ],
  [
    'verified Agent install build-script approval unbound',
    'scripts/run-locked-pnpm.mjs',
    'args[6] === `--allow-build=${name}`',
    "args[6].startsWith('--allow-build=')",
  ],
  [
    'Hermes installer integrity pin omitted',
    'scripts/install-p2-windows-agent.mjs',
    "sha256: '74225bf244253bfa5bc2b1d16fa3bb8618e199a53d1c0344b37ab9930696d3ba'",
    "sha256: '" + '0'.repeat(64) + "'",
  ],
  ['Agent package build-script approval omitted', 'scripts/install-p2-windows-agent.mjs', '      `--allow-build=${pin.name}`,\n', ''],
  [
    'Agent installer pnpm child loses the isolated prefix PATH',
    'scripts/install-p2-windows-agent.mjs',
    "  childEnvironment[pathKey] = `${prefix}${delimiter}${childEnvironment[pathKey] ?? ''}`;\n",
    '',
  ],
  [
    'Agent CLI version check uses ambient Node',
    'scripts/install-p2-windows-agent.mjs',
    "  checkEnvironment[pathKey] = `${dirname(process.execPath)}${delimiter}${checkEnvironment[pathKey] ?? ''}`;\n",
    '',
  ],
  ['Hermes installer child inherits the host autocrlf config', 'scripts/install-p2-windows-agent.mjs', '      GIT_CONFIG_GLOBAL: gitConfig,\n', ''],
  [
    'Windows suite receives a pnpm option delimiter',
    '.github/workflows/p2-windows-reusable.yml',
    "run check:p2-windows-ci '${{ inputs.suite }}'",
    "run check:p2-windows-ci -- '${{ inputs.suite }}'",
  ],
  [
    'Windows PowerShell child inherits ambient modules',
    'scripts/install-p2-windows-agent.mjs',
    "environment[modulePathKey] = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')",
    'environment[modulePathKey] = baseEnvironment[modulePathKey]',
  ],
  [
    'native Windows reparse rejection omitted',
    'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
    '!reparse_free(env, file.get(), path, "CONNECTOR_PATH_NO_FOLLOW_INVALID")',
    'true',
  ],
  [
    'Windows regular-file ChangeTime identity omitted',
    'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    'output->change_ns =\n      basic.ChangeTime.QuadPart',
    'output->change_ns =\n      basic.LastWriteTime.QuadPart',
  ],
  [
    'shared regular-file identity ignores same-tick replacement',
    'apps/core/src/composition/fs-target-discipline.ts',
    'left.mtimeNs === right.mtimeNs && left.changeNs === right.changeNs',
    'left.mtimeNs === right.mtimeNs',
  ],
  [
    'staging writer content digest omitted',
    'apps/core/src/composition/fs-target-discipline.ts',
    "return { ...identity, contentSha256: contentHash.digest('hex') };",
    'return identity;',
  ],
  [
    'same-identity rewritten staging cleanup accepted',
    'apps/core/src/composition/fs-target-discipline.ts',
    'if (assertRegularFileContent(expected, invalid, false, remove)) fsyncDirectory(dirname(current.path));',
    'if (assertRegularFileContent(expected, invalid, false, remove)) return;',
  ],
  [
    'Windows content verification permits concurrent writes',
    'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
    'FILE_SHARE_READ | FILE_SHARE_DELETE) ||',
    'FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE) ||',
  ],
  [
    'portable export reuses pre-link staging identity',
    'apps/core/src/composition/portable-archive-export.ts',
    'unlinkPublishedStagingRegularFileNoFollow(staged.path, publishedFile, invalid)',
    'unlinkRegularFileNoFollow(staged.path, staged, invalid)',
  ],
  [
    'backup reuses pre-link staging identity',
    'apps/core/src/composition/backup-restore.ts',
    'unlinkPublishedStagingRegularFileNoFollow(archiveTemporary, publishedFile, backupInvalid)',
    'unlinkRegularFileNoFollow(archiveTemporary, staged, backupInvalid)',
  ],
  [
    'support bundle reuses pre-link staging identity',
    'apps/core/src/composition/support-bundle.ts',
    'unlinkPublishedStagingRegularFileNoFollow(staged.path, published, invalid)',
    'unlinkRegularFileNoFollow(staged.path, staged, invalid)',
  ],
  [
    'Windows descriptor bypasses Node libuv owner',
    'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    'const int descriptor = uv_open_osfhandle(raw);',
    'const int descriptor = _open_osfhandle(reinterpret_cast<intptr_t>(raw), _O_RDONLY);',
  ],
  [
    'Windows libuv socket-header order regresses',
    'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    '#include <uv.h>\n\n#endif\n\n#include "secure_files_windows_internal.h"',
    '#include "secure_files_windows_internal.h"\n\n#endif\n\n#include <uv.h>',
  ],
  [
    'Windows directory-creation parent flush access omitted',
    'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
    'open_windows_directory(env, parent_path, false, &parent, READ_CONTROL | FILE_WRITE_DATA) ||\n      !verify_windows_scratch_directory_dacl',
    'open_windows_directory(env, parent_path, false, &parent, READ_CONTROL) ||\n      !verify_windows_scratch_directory_dacl',
  ],
  [
    'Windows published-directory parent DACL read access omitted',
    'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
    'FILE_WRITE_DATA | READ_CONTROL',
    'FILE_WRITE_DATA',
  ],
  [
    'Windows create collision loses EEXIST normalization',
    'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    '  if (error == ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS) {\n' +
      '    throw_error(env, "EEXIST", "EEXIST: already exists: " + path);\n' +
      '    return;\n' +
      '  }\n',
    '',
  ],
  [
    'development install loses executable declarations',
    'apps/core/src/composition/development-install-artifacts.ts',
    'sourceFiles(input.executableSourceRoot, developmentExecutablePaths())',
    'sourceFiles(input.executableSourceRoot, new Set())',
  ],
  [
    'retained reinstall accepts a foreign stable launcher',
    'apps/core/src/composition/development-install-artifacts.ts',
    'currentDigest !== input.existing.digest',
    'false',
  ],
  [
    'retained reinstall bypasses exact stable launcher removal',
    'apps/core/src/composition/development-install-artifacts.ts',
    'removeUtf8RegularFileIfExact(input.path, current.content)',
    'createUtf8RegularFileIfMissingOrExact(input.path, current.content)',
  ],
  [
    'retained reinstall loses the previous stable launcher descriptor',
    'apps/core/src/composition/installation-lifecycle-install-preparation.ts',
    '              return this.dependencies.materializer.prepareRetained({\n' +
      '                pairId: identities.pairId,\n' +
      '                executableGenerationId: identities.executableGenerationId,\n' +
      '                existingStableLauncher: current.launcherControl.stableLauncher,',
    '              return this.dependencies.materializer.prepareRetained({\n' +
      '                pairId: identities.pairId,\n' +
      '                executableGenerationId: identities.executableGenerationId,',
  ],
  [
    'stable launcher loses executable declarations',
    'apps/core/src/composition/stable-launcher-attestation.ts',
    'executablePaths: developmentExecutablePaths()',
    'executablePaths: new Set()',
  ],
  [
    'package upgrade loses executable declarations',
    'apps/core/src/composition/package-upgrade.ts',
    'executablePaths: developmentExecutablePaths()',
    'executablePaths: new Set()',
  ],
  [
    'package activation loses executable declarations',
    'apps/core/src/composition/package-upgrade-activation.ts',
    'walkArtifactFilesV1({ root: pair.executableRoot, invalid, executablePaths: developmentExecutablePaths() })',
    'walkArtifactFilesV1({ root: pair.executableRoot, invalid, executablePaths: new Set() })',
  ],
  [
    'installed attestation loses executable declarations',
    'apps/core/src/composition/installed-artifact-attestation.ts',
    'executablePaths: developmentExecutablePaths()',
    'executablePaths: new Set()',
  ],
  [
    'retained uninstall loses executable declarations',
    'apps/core/src/composition/installation-lifecycle-retained-uninstall.ts',
    'executablePaths: developmentExecutablePaths()',
    'executablePaths: new Set()',
  ],
  [
    'lifecycle cleanup loses executable declarations',
    'apps/core/src/composition/lifecycle-owned-artifact-cleanup.ts',
    'executablePaths: developmentExecutablePaths()',
    'executablePaths: new Set()',
  ],
  [
    'foreign Node helper loses Windows executable suffix',
    'scripts/node-toolchain-test-helper.mjs',
    "process.platform === 'win32' ? 'node.exe' : 'node'",
    "'node'",
  ],
  ['Windows owner-focused smoke denominator omitted', 'scripts/p2-windows-shared-preflight.mjs', "  'src/composition/fs-target-discipline.test.ts',\n", ''],
  [
    'Windows staging-file flush access omitted',
    'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
    'FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES',
    'FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES',
  ],
  [
    'candidate bootstrap no-follow omitted',
    'apps/core/src/candidate-attestation-main.ts',
    'return openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));',
    'return openSync(path, constants.O_RDONLY);',
  ],
  ['Windows RSS owner omitted', 'apps/core/performance/process-memory.ts', 'Get-Process -Id $env:SAPILUME_RSS_PID', 'Get-Process -Id 1'],
  [
    'unused Windows security implementation header restored',
    'packages/agent-connector-bridge/native/secure_files_common.h',
    '#include <windows.h>\n',
    '#include <secext.h>\n#include <windows.h>\n',
  ],
  [
    'Windows cross-translation-unit declaration omitted',
    'packages/agent-connector-bridge/native/secure_files_windows_internal.h',
    'DWORD nt_status_to_windows_error(NTSTATUS status);\n',
    '',
  ],
  [
    'NT hard-link ABI class drift',
    'packages/agent-connector-bridge/native/secure_files_windows_internal.h',
    'inline constexpr ULONG kNtFileLinkInformation = 11;',
    'inline constexpr ULONG kNtFileLinkInformation = 12;',
  ],
  [
    'Task metadata restored to registration info',
    'packages/agent-connector-bridge/native/secure_files_windows_desktop.cc',
    'result = definition.get()->get_Data(&metadata);',
    'result = registration.get()->get_Data(&metadata);',
  ],
  ['Credential Manager header omitted', 'packages/agent-connector-bridge/native/secure_files_windows_credentials.cc', '#include <wincred.h>\n', ''],
  [
    'Windows NT root regresses to double slash',
    'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    '  *root = L"\\\\??\\\\";\n',
    '  *root = L"\\\\\\\\??\\\\";\n',
  ],
  [
    'owner-only directory inheritance omitted',
    'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    '                : static_cast<BYTE>(OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE);',
    '                : 0;',
  ],
  [
    'elevated Windows token default owner rejected',
    'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    'EqualSid(owner, user->data()) || EqualSid(owner, default_owner.data())',
    'EqualSid(owner, user->data()) || EqualSid(owner, user->data())',
  ],
  [
    'owner-only DACL verifier bypasses elevated token ownership',
    'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    VERIFY_SECURITY_CONTEXT_OWNER,
    VERIFY_TOKEN_USER_OWNER,
  ],
  [
    'owner-only DACL sealer bypasses elevated token ownership',
    'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    SEAL_SECURITY_CONTEXT_OWNER,
    SEAL_TOKEN_USER_OWNER,
  ],
  [
    'Task Scheduler engine PID compared with parent process',
    'packages/agent-connector-bridge/src/windows-core-service.ts',
    'runtime.pid === taskEnginePid',
    'runtime.parentPid === taskEnginePid',
  ],
  ['Windows SDK target contract omitted', 'packages/agent-connector-bridge/binding.gyp', '"_WIN32_WINNT=0x0A00"', '"_WIN32_WINNT=0x0601"'],
  [
    'verified headers omitted from Windows receipt',
    'scripts/p2-windows-ci-receipt.mjs',
    '      nodeHeadersArtifactSha256: NODE_HEADERS_ARTIFACT.sha256,\n',
    '',
  ],
  [
    'verified node.lib omitted from Windows receipt',
    'scripts/p2-windows-ci-receipt.mjs',
    '      nodeImportLibraryArtifactSha256: nodeImportLibraryArtifact.sha256,\n',
    '',
  ],
  [
    'development executable source mutation check omitted',
    'scripts/build-development-executable-generation.mjs',
    '    before.sha256 !== after.sha256 ||\n',
    '',
  ],
  [
    'Darwin connector path uses host grammar',
    'packages/agent-connector-bridge/src/core-client.ts',
    "  return posix.join(homeDir, 'Library', 'Application Support', 'Sapilume', 'control', 'runtime');",
    "  return win32.join(homeDir, 'Library', 'Application Support', 'Sapilume', 'control', 'runtime');",
  ],
  [
    'staging Node executed before atomic publication',
    'scripts/bootstrap-node-toolchain.mjs',
    '    renameSync(staging, target);\n    published = true;\n    fsyncDirectory(root);\n' +
      "    const version = checkedCommand(join(target, runtimeRelativePath), ['--version']).trim();",
    "    const version = checkedCommand(nodePath, ['--version']).trim();\n" +
      '    renameSync(staging, target);\n    published = true;\n    fsyncDirectory(root);',
  ],
  ['platform performance omitted', 'package.json', ' && pnpm test:performance:p2-platform-reliability', ''],
  ['portable performance child omitted', 'scripts/p2-platform-reliability-gate.mjs', "'p2-portable-gate.mjs',", ''],
  ['lifecycle performance child omitted', 'scripts/p2-platform-reliability-gate.mjs', "'p2-lifecycle-gate.mjs',", ''],
  ['restore performance child omitted', 'scripts/p2-platform-reliability-gate.mjs', "'p2-restore-gate.mjs',", ''],
  ['package performance child omitted', 'scripts/p2-platform-reliability-gate.mjs', "'p2-package-gate.mjs',", ''],
  ['diagnostics performance child omitted', 'scripts/p2-platform-reliability-gate.mjs', "'p2-diagnostics-gate.mjs'", ''],
  [
    'platform CLI tests regain file concurrency',
    'scripts/p2-platform-reliability-gate.mjs',
    "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_TESTS)",
    "runtime.checked('--test', ...PLATFORM_TESTS)",
  ],
  [
    'portable toolchain tests regain file concurrency',
    'scripts/p2-portable-gate.mjs',
    "checked('--test', '--test-concurrency=1', ...TOOLCHAIN_TEST_FILES)",
    "checked('--test', ...TOOLCHAIN_TEST_FILES)",
  ],
  ['platform closure omitted', 'scripts/p2-06-local-gate.mjs', "['check:p2-platform-reliability'],", ''],
  [
    'process lock identity returns to PowerShell',
    'apps/core/src/composition/process-directory-lock.ts',
    'durability.windowsProcessIdentity(pid)',
    "spawnSync('powershell.exe', ['-Command', 'Get-CimInstance Win32_Process'])",
  ],
  [
    'exited Windows process regains a stale lock identity',
    'packages/agent-connector-bridge/native/secure_files_windows_process.cc',
    '  if (wait == WAIT_OBJECT_0)\n    return absent;\n',
    '',
  ],
  [
    'process liveness returns to exit-code checks',
    'packages/agent-connector-bridge/native/secure_files_windows_process.cc',
    'WaitForSingleObject(process.get(), 0)',
    'GetExitCodeProcess(process.get(), &exit_code)',
  ],
  ...WINDOWS_PHASE2_MUTATIONS,
];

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
  cpSync(join(SOURCE_ROOT, '.github'), join(scratch, '.github'), { recursive: true });
  cpSync(join(SOURCE_ROOT, 'scripts'), join(scratch, 'scripts'), { recursive: true });
  for (const file of ['.gitattributes', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    cpSync(join(SOURCE_ROOT, file), join(scratch, file));
  }
  for (const directory of ['apps', 'packages']) {
    cpSync(join(SOURCE_ROOT, directory), join(scratch, directory), {
      recursive: true,
      filter: (source) => !source.split(sep).some((segment) => ['node_modules', 'dist', 'coverage'].includes(segment)),
    });
  }
  const baseline = check(scratch);
  if (baseline.status !== 0) throw new Error(`isolated baseline failed\n${baseline.stdout}\n${baseline.stderr}`);
  for (const [name, target, search, replacement] of MUTATIONS) {
    const path = join(scratch, target);
    const original = readFileSync(path, 'utf8');
    writeFileSync(path, replaceExactly(original, search, replacement, name));
    const mutated = check(scratch);
    writeFileSync(path, original);
    if (mutated.status === 0 || !`${mutated.stdout}${mutated.stderr}`.includes('P2_PLATFORM_RELIABILITY_CHECK_FAILED')) {
      throw new Error(`${name}: mutation survived\n${mutated.stdout}\n${mutated.stderr}`);
    }
    process.stdout.write(`P2 platform mutation killed: ${name}\n`);
  }
  process.stdout.write(`P2 platform mutation gate: PASS (${MUTATIONS.length} mutations killed)\n`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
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
    search: '    await handle.close();\n',
    replacement: '',
    suite: 'src/composition/backup-archive.test.ts',
    testNamePattern: 'closes a newly opened output when Windows owner-only sealing fails',
  },
  {
    name: 'native Windows error detail is discarded at the connector boundary',
    target: 'packages/agent-connector-bridge/src/safe-files.ts',
    search: '  throw new ConnectorPathRejected(code, path, nativeError?.message);\n',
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
    },
    {
      name: 'package upgrade keeps the retired stable launcher',
      target: 'apps/core/src/composition/package-upgrade-activation.ts',
      search: '      ? replaceStableLauncherForActivatedTarget(active, current.launcherControl.stableLauncher)\n',
      replacement: '      ? current.launcherControl.stableLauncher\n',
      suite: 'src/composition/package-upgrade-launcher-swap.test.ts',
    },
    {
      name: 'stable launcher foreign drift is overwritten',
      target: 'apps/core/src/composition/package-upgrade-activation.ts',
      search: "  if (currentDigest !== stored.digest) throw invalid('stable launcher drifted from the lifecycle owner before replacement');\n",
      replacement: '',
      suite: 'src/composition/package-upgrade-launcher-swap.test.ts',
    },
    {
      name: 'stable launcher replacement is not projected to the lifecycle store',
      target: 'apps/core/src/composition/package-upgrade-activation.ts',
      search: '        stableLauncher: replacedStableLauncher,\n',
      replacement: '',
      suite: 'src/composition/package-upgrade-launcher-swap.test.ts',
    },
    {
      name: 'Windows connector data root ignores the explicit home directory owner',
      target: 'packages/agent-connector-bridge/src/core-client.ts',
      search: "options.localAppData ?? (options.homeDir === undefined ? process.env['LOCALAPPDATA'] : undefined) ??",
      replacement: "options.localAppData ?? process.env['LOCALAPPDATA'] ??",
      package: '@sapilume/agent-connector-bridge',
      suite: 'src/core-client.windows-credential.test.ts',
    },
  ]);
}
