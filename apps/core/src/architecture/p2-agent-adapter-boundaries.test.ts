import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** relative() uses the host separator; expectations are POSIX-anchored. Identity on POSIX hosts. */
const toPosixPath = (path: string): string => path.split(sep).join('/');

const coreRoot = fileURLToPath(new URL('../', import.meta.url));
const codexConnectorRoot = fileURLToPath(new URL('../../../codex-connector/src/', import.meta.url));
const clineConnectorRoot = fileURLToPath(new URL('../../../cline-connector/src/', import.meta.url));
const gatewayRoot = join(coreRoot, 'gateway', 'local-agent-gateway');
const loopbackRoot = join(coreRoot, 'adapters', 'loopback-http');
const agentAdapterRoots = ['codex', 'claude-code', 'opencode', 'hermes', 'cline', 'openclaw'].map((name) => join(coreRoot, 'adapters', name));
const AGENT_TYPE_LITERAL = '(?:codex|claude-code|opencode|hermes|cline|openclaw)';
const AGENT_TYPE_SELECTION = new RegExp(`(?:agentType\\s*={2,3}|case)\\s*['"]${AGENT_TYPE_LITERAL}['"]`, 'u');
const AGENT_PRODUCT_LANGUAGE = /\b(?:codex|claude(?:[ -]code)?|opencode|hermes|cline|openclaw)\b/iu;
const SHARED_OWNER_VIOLATION = new RegExp(
  [
    '@sapilume/contracts/connector-contract',
    '(?:CODEX|CLAUDE_CODE)_AGENT_TYPE',
    '(?:codex|claudeCode)InstallationId',
    '(?:class|interface|type)\\s+(?:Codex|Claude|Connector(?:Ingress|Exchange))',
  ].join('|'),
  'u',
);

function productionFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return productionFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('shared local Agent gateway boundary', () => {
  it('uses the canonical catalog descriptor schema for the browser directory contract', () => {
    const contract = readFileSync(join(gatewayRoot, 'agent-connection-contract.ts'), 'utf8');

    expect(contract).toMatch(/import \{[^}]*AgentAdapterIdentitySchema[^}]*SupportedAgentDescriptorSchema[^}]*\}/su);
    expect(contract).toContain("from '../../modules/user-control/agent-catalog-contract.js';");
    expect(contract).toMatch(/AgentListEntrySchema\s*=\s*SupportedAgentDescriptorSchema\.unwrap\(\)\s*\.extend/su);
    expect(contract).toContain('openGapCount: z.number().int().nonnegative()');
    expect(contract).not.toContain('gapIssueObjectKeys');
    expect(contract).not.toMatch(/AgentListDescriptorSchema|agentType:\s*AgentTypeIdSchema/);
  });

  it('keeps shared vNext and Codex-only extension wires behind explicit loopback seams', () => {
    const violations = productionFiles(gatewayRoot).flatMap((path) => {
      const source = readFileSync(path, 'utf8');
      return basename(path).startsWith('codex-') || SHARED_OWNER_VIOLATION.test(source) ? [relative(coreRoot, path)] : [];
    });
    expect(violations).toEqual([]);

    const loopbackCodexReferences = productionFiles(loopbackRoot).flatMap((path) =>
      /Codex|codex|Claude|claude|\bCONNECTOR_CONTRACT_VERSION\b|@sapilume\/contracts\/connector-contract/u.test(readFileSync(path, 'utf8'))
        ? [toPosixPath(relative(coreRoot, path))]
        : [],
    );
    expect(loopbackCodexReferences).toEqual(['adapters/loopback-http/server-dependencies.ts', 'adapters/loopback-http/server.ts']);
    const server = readFileSync(join(loopbackRoot, 'server.ts'), 'utf8');
    expect(server).toContain("import { registerAgentConnectorRoutes } from './agent-connector-routes.js';");
    expect(server).toContain("import { registerCodexExtensionRoutes } from '../codex/codex-extension-routes.js';");
    expect(server).toContain('registerAgentConnectorRoutes({');
    expect(server).toContain('registerCodexExtensionRoutes({');
    expect(server).not.toMatch(/v13|internal\/v1/u);
    expect(server).not.toMatch(/@sapilume\/contracts\/connector-contract|codexInstallationId|CONNECTOR_CONTRACT_VERSION/u);
    const dependencies = readFileSync(join(loopbackRoot, 'server-dependencies.ts'), 'utf8');
    expect(dependencies).toMatch(/import type \{ CodexAgentAdapter \} from '\.\.\/codex\/codex-agent-adapter\.js';/u);
    expect(dependencies).not.toMatch(/@sapilume\/contracts\/connector-contract|codexInstallationId|CONNECTOR_CONTRACT_VERSION/u);
  });

  it('routes every Connector event acceptance through the shared success contract', () => {
    const owners = [
      '../../../claude-code-connector/src/hook-main.ts',
      '../../../cline-connector/src/plugin.ts',
      '../../../codex-connector/src/hook-main.ts',
      '../../../hermes-connector/src/bridge.ts',
      '../../../openclaw-connector/src/plugin.ts',
      '../../../opencode-connector/src/plugin.ts',
    ].map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));

    for (const owner of owners) {
      const eventCalls = owner.match(/\bclient\.event\(/gu) ?? [];
      const successChecks = owner.match(/if \(!agentConnectorAcceptanceIsSuccessful\(acceptance\.outcome\)\)/gu) ?? [];
      expect(eventCalls.length).toBeGreaterThan(0);
      expect(successChecks).toHaveLength(eventCalls.length);
      expect(owner).not.toMatch(/acceptance\.outcome\s*!==\s*['"]ACCEPTED['"]/u);
    }
  });

  it('routes every Codex profile leaf through the bounded stable-file owner', () => {
    const support = readFileSync(join(coreRoot, 'adapters', 'codex', 'platform', 'codex-probe-support.ts'), 'utf8');
    const pluginProbe = readFileSync(join(coreRoot, 'adapters', 'codex', 'codex-plugin-probe.ts'), 'utf8');

    expect(support).toContain('readUtf8RegularFileNoFollow(path, maxBytes)');
    expect(support).toContain("readCodexProfileLeaf(join(codexHome, 'installation_id'), CODEX_INSTALLATION_ID_MAX_BYTES)");
    expect(pluginProbe.match(/readCodexProfileLeaf\(/gu)).toHaveLength(2);
    expect(`${support}\n${pluginProbe}`).not.toContain('readFileSync(');
  });

  it('settles the Codex supplemental watch through the shared SessionEnd route', () => {
    const routes = readFileSync(join(loopbackRoot, 'agent-connector-routes.ts'), 'utf8');
    const server = readFileSync(join(loopbackRoot, 'server.ts'), 'utf8');
    const watcher = readFileSync(join(coreRoot, 'adapters', 'codex', 'codex-session-end-watcher.ts'), 'utf8');

    expect(routes).toContain('await options.retireSessionObservation(parsed.data);');
    expect(routes.indexOf('connector.sessionEnded(parsed.data)')).toBeLessThan(routes.indexOf('await options.retireSessionObservation(parsed.data)'));
    expect(routes).not.toMatch(/['"]codex['"]/u);
    expect(server).toContain('request.agentType === options.codexAdapter.descriptor().agentType');
    expect(server).toContain('? options.sessionEndWatcher.cancel(request)');
    expect(watcher).toContain('if (watch?.settlement !== null && watch?.settlement !== undefined) await watch.settlement;');
    expect(watcher.indexOf('this.watches.delete(key);')).toBeLessThan(watcher.indexOf('await watch.settlement;'));
  });

  it('binds exactly the four native-plugin runtimes to their latest observed installation identity', () => {
    const sharedAdapter = readFileSync(join(coreRoot, 'adapters/agent-connector/native-plugin-agent-adapter.ts'), 'utf8');
    const service = readFileSync(join(coreRoot, 'adapters/agent-connector/agent-connector-service.ts'), 'utf8');
    const binding = readFileSync(join(coreRoot, 'adapters/agent-connector/agent-connector-binding.ts'), 'utf8');
    const nativeAdapters = agentAdapterRoots
      .flatMap((root) => productionFiles(root))
      .filter((path) => readFileSync(path, 'utf8').includes('extends NativePluginAgentAdapter'))
      .map((path) => toPosixPath(relative(coreRoot, path)))
      .sort();
    const runtimeOwners = ['cline', 'hermes', 'openclaw', 'opencode'].map((name) =>
      readFileSync(fileURLToPath(new URL(`../../../${name}-connector/src/${name === 'hermes' ? 'bridge' : 'plugin'}.ts`, import.meta.url)), 'utf8'),
    );

    expect(nativeAdapters).toEqual([
      'adapters/cline/cline-agent-adapter.ts',
      'adapters/hermes/hermes-agent-adapter.ts',
      'adapters/openclaw/openclaw-agent-adapter.ts',
      'adapters/opencode/opencode-agent-adapter.ts',
    ]);
    expect(sharedAdapter).toContain('expectedInstallationId: () => this.requireObservation().installationId');
    expect(service).toContain('expectedInstallationId: dependencies.expectedInstallationId');
    expect(binding.match(/matchesExpectedInstallation\(/gu)).toHaveLength(6);
    for (const owner of runtimeOwners) {
      expect(owner.match(/client\.bootstrap\(/gu)).toHaveLength(owner.match(/requireConnectorInstallationIdentity\(handshake\)/gu)?.length ?? 0);
    }
  });

  it('keeps every Cline profile path behind the shared CLINE_HOME resolver', () => {
    const ownerPath = fileURLToPath(new URL('../../../../packages/agent-connector-bridge/src/cline-profile-paths.ts', import.meta.url));
    const owner = readFileSync(ownerPath, 'utf8');
    const consumers = [
      ...productionFiles(join(coreRoot, 'adapters', 'cline')),
      join(coreRoot, 'composition', 'agent-adapter-stack.ts'),
      join(coreRoot, 'composition', 'install-layout.ts'),
      join(coreRoot, 'composition', 'production-lifecycle-external-effects.ts'),
      ...productionFiles(clineConnectorRoot),
    ];
    const duplicateOwners = consumers
      .filter((path) => {
        const source = readFileSync(path, 'utf8');
        // Cline's npm bin/.cline is a compiled executable, not its home/profile directory.
        const profileSource =
          path === join(coreRoot, 'adapters', 'cline', 'platform', 'cline-macos-native-host.ts')
            ? source.replace("join(bin, '.cline')", 'NATIVE_EXECUTABLE_CACHE')
            : source;
        return /env\[['"]CLINE_HOME['"]\]|['"]\.cline['"]/u.test(profileSource);
      })
      .map((path) => toPosixPath(relative(coreRoot, path)))
      .sort();
    const directConsumers = [
      join(coreRoot, 'adapters', 'cline', 'cline-native-history-source.ts'),
      join(coreRoot, 'adapters', 'cline', 'cline-plugin-probe.ts'),
      join(coreRoot, 'adapters', 'cline', 'platform', 'cline-probe.ts'),
      join(coreRoot, 'composition', 'agent-adapter-stack.ts'),
      join(coreRoot, 'composition', 'install-layout.ts'),
      join(clineConnectorRoot, 'plugin.ts'),
    ];

    expect(owner).toContain("env['CLINE_HOME'] ?? join(env['HOME'] ?? homedir(), '.cline')");
    expect(duplicateOwners).toEqual([]);
    expect(existsSync(join(coreRoot, 'adapters', 'cline', 'cline-paths.ts'))).toBe(false);
    for (const path of directConsumers) {
      expect(readFileSync(path, 'utf8')).toContain('@sapilume/agent-connector-bridge/cline-profile-paths');
    }
  });

  it('preflights installer identity before publishing and keeps operation-scoped rollback in each affected owner', () => {
    const installers = [
      'adapters/opencode/opencode-plugin-installer.ts',
      'adapters/hermes/hermes-plugin-installer.ts',
      'adapters/openclaw/openclaw-public-config-plugin-installer.ts',
    ].map((path) => readFileSync(join(coreRoot, path), 'utf8'));

    for (const installer of installers) {
      const operation = installer.slice(installer.indexOf('async installOrRepair'));
      expect(operation.indexOf('const identityPresent = this.queryInstallationIdentity();')).toBeLessThan(operation.indexOf('this.apply'));
      expect(operation).toContain('removeCreatedIdentity');
      expect(operation).toContain('rollbackFailures');
      expect(operation).toContain('installation failed and created objects could not be rolled back');
    }
  });

  it('keeps OpenCode host APIs behind one abortable settlement owner', () => {
    const owner = readFileSync(fileURLToPath(new URL('../../../opencode-connector/src/plugin.ts', import.meta.url)), 'utf8');

    expect(owner).toContain('const OPENCODE_HOST_CALL_TIMEOUT_MS = 5_000;');
    expect(owner).toContain('async function boundedOpenCodeHostCall<T>');
    expect(owner.match(/\bboundedOpenCodeHostCall\(/gu)).toHaveLength(2);
    expect(owner).toContain('controller.abort(timeoutError);');
    expect(owner).toContain("'OPENCODE_ASSISTANT_MESSAGE_TIMEOUT'");
    expect(owner).toContain("'OPENCODE_TUI_NOTICE_TIMEOUT'");
    expect(owner).not.toMatch(/await\s+input\.client\.(?:session\.message|tui\.showToast)\(/u);
  });

  it('never discards Hermes gap-writer receipts', () => {
    const owner = readFileSync(fileURLToPath(new URL('../../../hermes-connector/src/bridge.ts', import.meta.url)), 'utf8');

    expect(owner).toContain('function recordGap(');
    expect(owner).toContain('): boolean {');
    expect(owner.match(/\brequireGapReceipt\(/gu)).toHaveLength(5);
    expect(owner).toContain('error_code: HERMES_GAP_MARKER_PERSIST_FAILED');
    expect(owner).toContain('const gapRecorded = recordGap(');
    expect(owner).not.toMatch(/^\s*appendAgentConnectorGapMarker\([^)]/mu);
  });

  it('has no shared Core branch that selects behavior from a first-round Agent literal', () => {
    const violations = productionFiles(coreRoot).flatMap((path) => {
      if (agentAdapterRoots.some((root) => path.startsWith(root)) || path.endsWith(join('user-control', 'agent-catalog.ts'))) {
        return [];
      }
      const source = readFileSync(path, 'utf8');
      return AGENT_TYPE_SELECTION.test(source) ? [relative(coreRoot, path)] : [];
    });

    expect(violations).toEqual([]);
  });

  it('keeps Agent-specific product language out of shared domain behavior', () => {
    const sharedDomainFiles = [...productionFiles(join(coreRoot, 'application')), ...productionFiles(join(coreRoot, 'modules'))];
    const violations = sharedDomainFiles.flatMap((path) => {
      if (path.endsWith(join('user-control', 'agent-catalog.ts'))) return [];
      return AGENT_PRODUCT_LANGUAGE.test(readFileSync(path, 'utf8')) ? [relative(coreRoot, path)] : [];
    });

    expect(violations).toEqual([]);
  });

  it('does not retain any replaced Codex owner path or compatibility entry', () => {
    const retired = [
      'gateway/local-agent-gateway/codex-plugin-identity.ts',
      'gateway/local-agent-gateway/connector-ingress.ts',
      'gateway/local-agent-gateway/context-exchange-coordinator.ts',
      'adapters/loopback-http/connector-routes.ts',
      'composition/session-end-observation.ts',
      'support/session-end-watcher.ts',
      'support/gap-projection.ts',
      'platform/macos-codex-plugin-probe.ts',
      'platform/macos-codex-probe.ts',
      'platform/macos-process-identity.ts',
      'adapters/codex/platform/macos-codex-probe.ts',
      'adapters/codex/platform/windows-process-tree.ts',
      'adapters/openclaw/windows-openclaw-plugin-composition.ts',
      'adapters/openclaw/windows-openclaw-probe-composition.ts',
    ].filter((path) => existsSync(join(coreRoot, path)));

    expect(retired).toEqual([]);
  });

  it('keeps one bounded Windows process-tree owner and exact-close Agent cleanup', () => {
    const adapterRoot = join(coreRoot, 'adapters');
    const processTreePath = join(adapterRoot, 'agent-connector', 'windows-process-tree.ts');
    const processTree = readFileSync(processTreePath, 'utf8');
    const runner = readFileSync(join(adapterRoot, 'agent-connector', 'cli-process-runner.ts'), 'utf8');
    const taskkillOwners = productionFiles(adapterRoot)
      .filter((path) => readFileSync(path, 'utf8').includes("execFile('taskkill.exe'"))
      .map((path) => toPosixPath(relative(coreRoot, path)));

    expect(taskkillOwners).toEqual(['adapters/agent-connector/windows-process-tree.ts']);
    expect(processTree).toContain('const WINDOWS_PROCESS_TREE_TERMINATION_MAX_MS = 5_000;');
    expect(processTree).toContain("taskkill?.kill('SIGKILL')");
    expect(processTree).toContain("new Error('WINDOWS_PROCESS_TREE_HELPER_UNREAPED'");
    expect(processTree).toContain('finish(unreaped, unreaped.message);');
    expect(processTree).not.toContain('processIsGone');
    expect(processTree).toContain('secureNativeFiles.windowsProcessIdentity(referencedPid)');
    expect(processTree).toContain('referencedPids.length > 1');
    expect(runner).toContain('await terminateWindowsProcessTree(child.pid, true);');
    expect(runner).toContain('await waitForChildClose(closed, CHILD_CLOSE_MAX_MS)');
    expect(runner).toContain("child.kill('SIGKILL')");
    expect(runner).toContain('AGENT_CLI_STDOUT_ERROR');
    expect(runner).toContain('AGENT_CLI_STDERR_ERROR');
    expect(runner).toContain("finish(unsettledFailure('AGENT_CLI_PROCESS_CLOSE_TIMEOUT'");
    expect(runner).toContain("finish(cleanupFailure('AGENT_CLI_PROCESS_TERMINATION_FAILED'");
    expect(runner).toContain("child.once('close', childClosed);");
    expect(runner).toContain('this.children.delete(owned);');
    expect(runner).toContain("child.on('error', childError);");
  });

  it('keeps OpenClaw native registration and config observation behind one public-config owner', () => {
    const rootInstaller = readFileSync(join(coreRoot, 'adapters/openclaw/openclaw-plugin-root-installer.ts'), 'utf8');
    const publicConfigInstaller = readFileSync(join(coreRoot, 'adapters/openclaw/openclaw-public-config-plugin-installer.ts'), 'utf8');
    const publicConfigObservation = readFileSync(join(coreRoot, 'adapters/openclaw/openclaw-public-config-plugin-observation.ts'), 'utf8');
    const composition = readFileSync(join(coreRoot, 'adapters/openclaw/openclaw-platform-composition.ts'), 'utf8');
    const historyReader = readFileSync(join(coreRoot, 'adapters/openclaw/openclaw-conversation-history-reader.ts'), 'utf8');
    const nativeHistory = readFileSync(join(coreRoot, 'adapters/openclaw/openclaw-native-history-source.ts'), 'utf8');
    const agentStack = readFileSync(join(coreRoot, 'composition/agent-adapter-stack.ts'), 'utf8');
    const effects = readFileSync(join(coreRoot, 'composition/production-lifecycle-external-effects.ts'), 'utf8');
    const platformSelectors = productionFiles(join(coreRoot, 'adapters', 'openclaw'))
      .filter((path) => /process\.platform|platform\s*===\s*['"]win32['"]/u.test(readFileSync(path, 'utf8')))
      .map((path) => toPosixPath(relative(coreRoot, path)));

    expect(rootInstaller).not.toMatch(/process\.platform|win32|config', 'get', 'plugins'|plugins', 'install'/u);
    expect(rootInstaller).not.toContain('Promise<readonly string[]>');
    expect(publicConfigInstaller).toContain('async residue(): Promise<readonly string[]>');
    expect(publicConfigObservation).toContain("['config', 'get', 'plugins', '--json']");
    expect(platformSelectors).toEqual(['adapters/openclaw/openclaw-platform-composition.ts']);
    expect(composition).toContain('export function openClawPublicConfigPlatform(platform: NodeJS.Platform = process.platform)');
    expect(composition).toContain("return platform === 'darwin' || platform === 'win32';");
    expect(composition).toContain('if (!openClawPublicConfigPlatform(platform)) throw new Error(`OPENCLAW_PLATFORM_UNSUPPORTED:${platform}`);');
    expect(composition).toContain('lifecycle: new OpenClawPublicConfigPluginInstaller');
    expect(composition).toContain('plugin: new OpenClawPublicConfigPluginProbe');
    expect(composition).toContain('requireSupportedVersionForDefaultPreference: true');
    expect(composition).not.toContain('new OpenClawPluginRootInstaller');
    expect(composition).not.toContain('new FileOpenClawPluginProbe');
    expect(existsSync(join(coreRoot, 'adapters/openclaw/openclaw-plugin-installer.ts'))).toBe(false);
    expect(existsSync(join(coreRoot, 'adapters/openclaw/openclaw-plugin-probe.ts'))).toBe(false);
    expect(historyReader).toContain('if (openClawPublicConfigPlatform()) assertOpenClawHistoryLive(control);');
    expect(nativeHistory).toContain('readSessionTranscriptRawDelta(input)');
    expect(nativeHistory).toContain('this.processPolicy = openClawHistoryProcessPolicy(platform);');
    expect(nativeHistory).toContain('this.processPolicy.resolveExecutableInvocation?.(executable, this.environment)');
    expect(nativeHistory).not.toContain('sessions.json');
    expect(agentStack).toContain('createOpenClawPlatformComposition({');
    expect(agentStack).toContain('requireSupportedVersionForDefaultPreference: openClawPlatform.requireSupportedVersionForDefaultPreference');
    expect(effects).toContain('createOpenClawPlatformComposition({');
    expect(effects).toContain('const usesOpenClawPublicConfig = openClawPublicConfigPlatform();');
    expect(effects).toMatch(/usesOpenClawPublicConfig[\s\S]*?capturePluginRootState\(\)/u);
    expect(effects).toMatch(/!legacy && usesOpenClawPublicConfig[\s\S]*?retireResetInstance\(instance, operationKey\)/u);
    expect(effects).toMatch(/usesOpenClawPublicConfig[\s\S]*?captureRegistrationState\(\)/u);
  });

  it('keeps Codex platform capabilities behind one policy and only transport-local host readers', () => {
    const adapterRoot = join(coreRoot, 'adapters/codex');
    const policy = readFileSync(join(adapterRoot, 'codex-platform-policy.ts'), 'utf8');
    const posix = readFileSync(join(coreRoot, 'adapters/codex/codex-app-server-process-lifecycle.ts'), 'utf8');
    const windows = readFileSync(join(coreRoot, 'adapters/codex/platform/windows-codex-app-server-process-lifecycle.ts'), 'utf8');
    const integration = readFileSync(join(adapterRoot, 'codex-history-integration.ts'), 'utf8');
    const nativeHistory = readFileSync(join(adapterRoot, 'codex-native-history-source.ts'), 'utf8');
    const threadClient = readFileSync(join(adapterRoot, 'codex-app-server-client.ts'), 'utf8');
    const cliProcess = readFileSync(join(adapterRoot, 'codex-cli-process.ts'), 'utf8');
    const sessionObservation = readFileSync(join(adapterRoot, 'codex-session-end-observation.ts'), 'utf8');
    const pluginInstaller = readFileSync(join(adapterRoot, 'codex-plugin-installer.ts'), 'utf8');
    const pluginProbe = readFileSync(join(adapterRoot, 'codex-plugin-probe.ts'), 'utf8');
    const windowsCi = readFileSync(join(adapterRoot, 'codex-windows-ci.integration.test.ts'), 'utf8');
    const agentStack = readFileSync(join(coreRoot, 'composition/agent-adapter-stack.ts'), 'utf8');
    const connectorHostProcess = readFileSync(join(codexConnectorRoot, 'codex-host-process.ts'), 'utf8');
    const platformReaders = productionFiles(adapterRoot)
      .filter((path) => readFileSync(path, 'utf8').includes('process.platform'))
      .map((path) => toPosixPath(relative(coreRoot, path)))
      .sort();
    const highLevelPlatformConstructors = productionFiles(adapterRoot)
      .filter((path) => /new (?:Windows|Posix)(?:CodexProbe|CodexAppServerProcessLifecycle|ProcessStartMarkerProbe)\b/u.test(readFileSync(path, 'utf8')))
      .map((path) => toPosixPath(relative(coreRoot, path)))
      .sort();

    expect(`${integration}\n${nativeHistory}\n${threadClient}\n${sessionObservation}\n${pluginInstaller}\n${pluginProbe}`).not.toContain('process.platform');
    expect(platformReaders).toEqual(['adapters/codex/codex-platform-policy.ts', 'adapters/codex/platform/posix-codex-probe.ts']);
    expect(cliProcess).toContain('return cliProcessInvocation(');
    expect(cliProcess).toContain('await processCliVersionRunner(');
    expect(highLevelPlatformConstructors).toEqual(['adapters/codex/codex-platform-policy.ts']);
    expect(connectorHostProcess.match(/process\.platform/gu)).toHaveLength(1);
    expect(connectorHostProcess).toContain("process.platform === 'win32' ? readWindowsProcessRecord(pid) : readPosixProcessRecord(pid)");
    expect(policy).toContain("platform === 'win32'");
    expect(policy).toContain("minimumThreadCliVersion: '0.146.0'");
    expect(policy).toContain("minimumThreadCliVersion: '0.147.0'");
    expect(policy).toContain('createInstallationProbe: (timeoutMs) => new WindowsCodexProbe(timeoutMs)');
    expect(policy).toContain('new PosixCodexProbe(timeoutMs, { platform: posixInstallationPlatform(platform) })');
    expect(policy).toContain('createProcessStartMarkerProbe: () => new WindowsProcessStartMarkerProbe()');
    expect(policy).toContain('pluginHookCommand(args: readonly string[]): CodexPluginHookCommand;');
    expect(policy).toContain('command: posixHookCommand(args)');
    expect(policy).toContain("commandWindows: '& ' + args.map((arg) => \"'\" + arg.replaceAll(\"'\", \"''\") + \"'\").join(' ')");
    expect(agentStack).not.toMatch(/process\.platform|WindowsCodexProbe|PosixCodexProbe/u);
    expect(agentStack).toContain('const codexPlatformPolicy = createCodexPlatformPolicy();');
    expect(agentStack).toContain('deps.codexProbe ?? codexPlatformPolicy.createInstallationProbe(config.codexProbeTimeoutMs.value)');
    expect(agentStack).toContain('codexPlatformPolicy,');
    expect(integration).toContain('platformPolicy.minimumThreadCliVersion');
    expect(sessionObservation).toContain('platformPolicy.createProcessStartMarkerProbe(config.codexHostProcessProbeTimeoutMs.value)');
    expect(nativeHistory).toContain('!stableVersionAtLeast(parsed.data.thread.cliVersion, this.minimumThreadCliVersion)');
    expect(existsSync(join(adapterRoot, 'codex-app-server-process-composition.ts'))).toBe(false);
    expect(posix).toContain('const POSIX_CHILD_FORCE_EXIT_MAX_MS = 1_000;');
    expect(posix).toContain("readonly sessionSettlement = 'baseline-posix';");
    expect(posix).toContain('process.kill(-processGroupId, signal)');
    expect(posix).toContain('await waitForProcessGroupExit(child.pid, POSIX_CHILD_FORCE_EXIT_MAX_MS)');
    expect(posix).not.toContain('waitForProcessGroupSettlement');
    expect(windows).toContain('const WINDOWS_CHILD_FORCE_EXIT_MAX_MS = 5_000;');
    expect(windows).toContain("readonly sessionSettlement = 'bounded-windows';");
    expect(windows).toContain('treeTermination = terminateWindowsProcessTree(child.pid, true);');
    expect(windows).toContain('await treeTermination;');
    expect(windows.indexOf('treeTermination = terminateWindowsProcessTree')).toBeLessThan(windows.indexOf('child.stdin.end()'));
    expect(windows).toContain('await waitAtMost(closed, WINDOWS_CHILD_FORCE_EXIT_MAX_MS)');
    expect(threadClient.match(/function executeJsonRpcRequests</gu)).toHaveLength(1);
    expect(threadClient.match(/function createJsonRpcOutputReader\(/gu)).toHaveLength(1);
    expect(threadClient).toContain('async function runBaselineSession<T>');
    expect(threadClient).toContain('async function runBoundedWindowsSession<T>');
    expect(threadClient).toContain("this.options.processLifecycle.sessionSettlement === 'baseline-posix'");
    expect(threadClient).toContain('const remaining = input.deadlineAtMs - Date.now();');
    expect(windowsCi).toContain("const cellCommand = formalCodexCell ? windowsAgentCellCommand('codex') : null;");
    expect(windowsCi).toContain("expect(initial.cli).toEqual({ version: '0.146.0', error: null });");
    expect(windowsCi).toContain('const completion = new CliProcessRunner().run({');
    expect(windowsCi).toContain('function observeRunCompletion<T>(run: Promise<T>)');
    expect(windowsCi).toContain('async function requireRunResult<T>');
    expect(windowsCi).toContain('function assertExpectedFormalCliSettlement(result: CliProcessResult)');
    expect(windowsCi).toContain('const observation = observeRunCompletion<CliProcessResult>(completion);');
    expect(windowsCi).toContain('const result = await requireRunResult(observation);');
    expect(windowsCi).toContain('assertExpectedFormalCliSettlement(result);');
    expect(windowsCi).toContain('await expect(settleWithin(observation.settled, 500)).resolves.toEqual({ ok: false, error: failure });');
    expect(windowsCi).toContain('await expect(settleWithin(requireRunResult(observation), 500)).rejects.toBe(failure);');
    expect(windowsCi).not.toContain('void completion.then(() =>');
    expect(windowsCi).not.toMatch(/\bspawn\(|terminateWindowsProcessTree/u);
  });

  it('projects the canonical catalog descriptor without a second field owner', () => {
    // Normalize CRLF on the read side only; the assertions below keep their exact LF semantics.
    const service = readFileSync(join(gatewayRoot, 'agent-catalog-service.ts'), 'utf8').replace(/\r\n/g, '\n');
    expect(service).toContain('return { ...descriptor, provider: null };');
    expect(service).toContain('...descriptor,\n        provider: {');
    expect(service).not.toMatch(/evidenceGrade:\s*descriptor|surfaces:\s*descriptor\.surfaces\.map/u);
  });
});
