export const RUNTIME_PLATFORM_MUTATIONS = Object.freeze([
  {
    order: 7,
    mutation: [
      'Windows cold-start budget removed',
      'scripts/build-development-executable-generation.test.mjs',
      "process.platform === 'win32' ? 60_000 : 25_000",
      '25_000',
    ],
  },
  {
    order: 8,
    mutation: [
      'Windows smoke stage diagnostics removed',
      'scripts/build-development-executable-generation.test.mjs',
      "const stage = (value) => process.stderr.write('SAPILUME_DEVELOPMENT_SMOKE_STAGE:' + value + '\\\\n');",
      'const stage = (value) => void value;',
    ],
  },
  {
    order: 17,
    mutation: [
      'Windows Agent artifact download regains unchecked short writes',
      'scripts/install-p2-windows-agent.mjs',
      '      writeFileSync(descriptor, chunk);',
      '      writeSync(descriptor, chunk);',
    ],
  },
  {
    order: 31,
    mutation: ['pnpm archive failure owner omitted', 'scripts/bootstrap-node-toolchain.mjs', "tarEntries(path, 'z', fail)", "tarEntries(path, 'z')"],
  },
  {
    order: 32,
    mutation: [
      'Windows tar CRLF normalization omitted',
      'scripts/node-toolchain-archive.mjs',
      'const names = namesOutput.trimEnd().split(/\\r?\\n/u);',
      "const names = namesOutput.trimEnd().split('\\n');",
    ],
  },
  {
    order: 33,
    mutation: ['exact Node version checkout owner omitted', '.gitattributes', '.node-version text eol=lf', '.node-version text'],
  },
  {
    order: 38,
    mutation: [
      'runtime distribution reused as build-header owner',
      'scripts/prepare-node-build-headers.mjs',
      'approvedRegularArtifact(requestedArchive, NODE_HEADERS_ARTIFACT, fail)',
      'approvedRegularArtifact(requestedArchive, nodeArtifactFor(process.platform, process.arch), fail)',
    ],
  },
  {
    order: 39,
    mutation: [
      'npm config launch form bypasses platform owner',
      'scripts/run-locked-pnpm.mjs',
      'npm_config_node_gyp: nodeGypNpmConfigPath(process.platform, nodeGypShimPath, nodeGypEntrypoint)',
      'npm_config_node_gyp: nodeGypShimPath',
    ],
  },
  {
    order: 40,
    mutation: [
      'macOS-real plan authorization omitted',
      'scripts/run-macos-real-tests.mjs',
      '  authorizeMacosRealExecution(plan, command.digest, process.env);\n',
      '',
    ],
  },
  {
    order: 41,
    mutation: [
      'macOS-real exact SHA attestation omitted',
      'scripts/run-macos-real-tests.mjs',
      '  assertExactRepositories(plan, blueprintRoot);\n  assertNativeInstallations(plan);\n  mkdirSync(plan.tempRoot',
      '  assertNativeInstallations(plan);\n  mkdirSync(plan.tempRoot',
    ],
  },
  {
    order: 42,
    mutation: [
      'macOS-real root loses exclusive creation',
      'scripts/run-macos-real-tests.mjs',
      'mkdirSync(plan.tempRoot, { recursive: false, mode: 0o700 })',
      'mkdirSync(plan.tempRoot, { recursive: true, mode: 0o700 })',
    ],
  },
  {
    order: 43,
    mutation: [
      'macOS-real child bypasses reviewed executable',
      'scripts/run-macos-real-tests.mjs',
      'child = spawn(command.executable, command.arguments',
      "child = spawn('pnpm', command.arguments",
    ],
  },
  {
    order: 45,
    mutation: [
      'macOS native Keychain create owner omitted',
      'packages/agent-connector-bridge/native/secure_files_macos_credentials.cc',
      'SecKeychainItemCreateFromContent(',
      'SecKeychainFindGenericPassword(',
    ],
  },
  {
    order: 46,
    mutation: [
      'macOS native Keychain trusted-caller stop omitted',
      'packages/agent-connector-bridge/native/secure_files_macos_credentials.cc',
      'MACOS_KEYCHAIN_ACCESS_REPAIR_REQUIRES_TRUSTED_CALLER',
      'MACOS_KEYCHAIN_ACCESS_FAILED',
    ],
  },
  {
    order: 47,
    mutation: [
      'Darwin reboot device observation treated as persistent identity',
      'apps/core/src/composition/root-identity-v1.ts',
      "left.platform === 'darwin' || left.deviceIdDecimal === right.deviceIdDecimal",
      'left.deviceIdDecimal === right.deviceIdDecimal',
    ],
  },
  {
    order: 48,
    mutation: [
      'production repair durable resume omitted',
      'apps/core/src/composition/production-installation-lifecycle.ts',
      "    if (current?.coordinatorPayload.currentOperation?.kind === 'REPAIR') {\n",
      '',
    ],
  },
  {
    order: 49,
    mutation: [
      'descendant pnpm resolver omitted',
      'scripts/run-locked-pnpm.mjs',
      '  const lockedPnpmShim = pnpmShim(process.platform, nodeExecutable, pnpmEntrypoint);\n',
      '',
    ],
  },
  {
    order: 50,
    mutation: [
      'verified Agent lock phase boundary omitted',
      'scripts/run-locked-pnpm.mjs',
      'verified Agent lock command escaped its exact phase',
      'Agent lock command escaped',
    ],
  },
  {
    order: 51,
    mutation: [
      'verified Agent offline install can regain network access',
      'scripts/run-locked-pnpm.mjs',
      "(phase === 'fetch' || args[8] === '--offline')",
      'true',
    ],
  },
  {
    order: 52,
    mutation: [
      'Agent complete lock inventory pin omitted',
      'scripts/install-p2-windows-agent.mjs',
      "  if (contract.digest !== pin.inventorySha256) fail('npm Agent complete lock inventory drifted');\n",
      '',
    ],
  },
  {
    order: 53,
    mutation: [
      'Agent installer stops publishing the exact project bin directory',
      'scripts/install-p2-windows-agent.mjs',
      "  appendFileSync(process.env.GITHUB_PATH, `${bin}\\n`, 'utf8');\n",
      '',
    ],
  },
  {
    order: 54,
    mutation: [
      'Agent CLI version check uses ambient Node',
      'scripts/install-p2-windows-agent.mjs',
      "  checkEnvironment[pathKey] = `${dirname(process.execPath)}${delimiter}${checkEnvironment[pathKey] ?? ''}`;\n",
      '',
    ],
  },
  {
    order: 55,
    mutation: [
      'Hermes installer child inherits the host autocrlf config',
      'scripts/install-p2-windows-agent.mjs',
      '  const gitEnvironment = withoutAmbientResolvers(process.env, { GIT_CONFIG_GLOBAL: gitConfig });\n',
      '  const gitEnvironment = withoutAmbientResolvers(process.env);\n',
    ],
  },
  {
    order: 56,
    mutation: [
      'Hermes installer loses Windows long paths',
      'scripts/install-p2-windows-agent.mjs',
      "  writeFileSync(gitConfig, '[core]\\n\\tautocrlf = false\\n\\tlongpaths = true\\n', { flag: 'wx', mode: 0o600 });\n",
      "  writeFileSync(gitConfig, '[core]\\n\\tautocrlf = false\\n', { flag: 'wx', mode: 0o600 });\n",
    ],
  },
  {
    order: 58,
    mutation: [
      'Windows PowerShell child inherits ambient modules',
      'scripts/install-p2-windows-agent.mjs',
      "environment[modulePathKey] = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')",
      'environment[modulePathKey] = baseEnvironment[modulePathKey]',
    ],
  },
  {
    order: 84,
    mutation: [
      'foreign Node helper loses Windows executable suffix',
      'scripts/node-toolchain-test-helper.mjs',
      "process.platform === 'win32' ? 'node.exe' : 'node'",
      "'node'",
    ],
  },
  {
    order: 106,
    mutation: [
      'staging Node executed before atomic publication',
      'scripts/bootstrap-node-toolchain.mjs',
      [
        '    renameSync(staging, target);',
        '    published = true;',
        '    fsyncDirectory(root);',
        "    const version = checkedCommand(join(target, runtimeRelativePath), ['--version']).trim();",
      ].join('\n'),
      [
        "    const version = checkedCommand(nodePath, ['--version']).trim();",
        '    renameSync(staging, target);',
        '    published = true;',
        '    fsyncDirectory(root);',
      ].join('\n'),
    ],
  },
  {
    order: 123,
    mutation: ['Windows Codex 0.146 contract drifts', 'scripts/check-p2-windows-agent-install-contract.mjs', "codex: '0.146.0'", "codex: '0.147.0'"],
  },
  {
    order: 145,
    mutation: [
      'Windows Agent download budget loses its pinned minimum throughput',
      'scripts/install-p2-windows-agent.mjs',
      'const DOWNLOAD_MINIMUM_BYTES_PER_SECOND = 512 * 1024;',
      'const DOWNLOAD_MINIMUM_BYTES_PER_SECOND = 5 * 1024 * 1024;',
    ],
  },
  {
    order: 216,
    mutation: [
      'macOS-real native installation attestation omitted',
      'scripts/run-macos-real-tests.mjs',
      '  assertNativeInstallations(plan);\n  mkdirSync(plan.tempRoot',
      '  mkdirSync(plan.tempRoot',
    ],
  },
  {
    order: 217,
    mutation: [
      'macOS-real cell bypasses native probe owner',
      'scripts/run-macos-real-tests.mjs',
      'runMacosAgentVersionProbe(command, (argumentsList, timeout) =>',
      'unverifiedProbe(command, (argumentsList, timeout) =>',
    ],
  },
  {
    order: 218,
    mutation: [
      'macOS-real native probe inherits the developer environment',
      'scripts/run-macos-real-tests.mjs',
      '              env: isolatedEnvironment,',
      '              env: process.env,',
    ],
  },
  {
    order: 219,
    mutation: [
      'macOS-real native probe omits exact version verification',
      'scripts/macos-real-scope.mjs',
      '  verifyMacosAgentVersion(command, result);',
      '  void result;',
    ],
  },
  {
    order: 220,
    mutation: [
      'macOS-real native probe ignores profile preparation failure',
      'scripts/macos-real-scope.mjs',
      'if (prepared.status !== 0 || prepared.error !== undefined) invalid(`${command.cell} native profile preparation failed: ${nativeDiagnostic(prepared)}`);',
      'void prepared;',
    ],
  },
]);
