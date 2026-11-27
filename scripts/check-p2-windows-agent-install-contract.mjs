import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readAgentLockInventory } from './p2-windows-agent-inventory.mjs';

function requireText(source, text, detail, fail) {
  if (!source.includes(text)) fail(detail);
}

export function checkP2WindowsAgentInstallContract(root, fail) {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const agentInstaller = read('scripts/install-p2-windows-agent.mjs');
  const installationEvidence = read('scripts/p2-windows-agent-installation-evidence.mjs');
  const lockedPnpm = read('scripts/run-locked-pnpm.mjs');
  const reusable = read('.github/workflows/p2-windows-reusable.yml');

  requireText(lockedPnpm, 'verified Agent lock command escaped its exact phase', 'Agent lock fetch/install boundary is not exact', fail);
  requireText(lockedPnpm, "args[8] === '--offline'", 'verified Agent install is not forced offline after prefetch', fail);
  requireText(lockedPnpm, "npm_config_registry: 'https://registry.npmjs.org/'", 'Agent fetch can inherit a foreign registry', fail);
  if (existsSync(join(root, 'scripts/install-p2-windows-agent.ps1'))) fail('unverified PowerShell Agent installer remains');
  requireText(reusable, 'scripts/install-p2-windows-agent.mjs', 'Windows workflow does not use the verified Agent installer owner', fail);
  requireText(reusable, "'--', 'run', 'check:p2-windows-ci', '${{ inputs.suite }}'", 'Windows workflow does not forward the exact suite argument', fail);
  if (reusable.includes("'run', 'check:p2-windows-ci', '--'")) fail('Windows workflow forwards a pnpm option delimiter into the suite owner');
  for (const contract of ['--node-archive', '--node-headers-archive', '--node-import-library']) {
    requireText(reusable, contract, `Agent installer omits ${contract}`, fail);
  }
  if (agentInstaller.includes('npm.cmd') || agentInstaller.includes('Invoke-RestMethod')) {
    fail('Agent installer retains a system npm or download-and-execute path');
  }
  for (const [suite, expectedVersion] of Object.entries({ cline: '3.0.61', codex: '0.146.0', openclaw: '2026.11.8', opencode: '1.18.18' })) {
    const inventory = readAgentLockInventory(suite);
    if (inventory.inventory.root.version !== expectedVersion) fail(`${suite} root package version drifted`);
    requireText(agentInstaller, inventory.digest, `${suite} complete npm inventory digest is not pinned`, fail);
  }
  requireText(agentInstaller, 'CLAUDE_NATIVE_INVENTORY_SHA256', 'Claude native signed inventory is absent', fail);
  requireText(agentInstaller, 'HERMES_INVENTORY_SHA256', 'Hermes complete frozen inventory is absent', fail);
  requireText(agentInstaller, "headers: { 'accept-encoding': 'identity' }", 'Agent installer download encoding is not byte-exact', fail);
  requireText(
    agentInstaller,
    'const DOWNLOAD_MINIMUM_BYTES_PER_SECOND = 512 * 1024;',
    'Agent installer download budget no longer preserves its pinned minimum throughput',
    fail,
  );
  if ((agentInstaller.match(/AbortSignal\.timeout\(pinnedArtifactDownloadTimeoutMs\(expectedBytes\)\)/gu) ?? []).length !== 2) {
    fail('not every Agent artifact download uses the size-derived bounded deadline');
  }
  if (agentInstaller.includes('AbortSignal.timeout(120_000)')) fail('Agent installer retains the uniform short download deadline');
  requireText(agentInstaller, 'receivedBytes + value.byteLength > expectedBytes', 'Agent installer buffers an unbounded download before verification', fail);
  requireText(
    agentInstaller,
    'downloaded artifact did not match its pre-pinned digest and byte count',
    'Agent installer does not verify bytes before execution',
    fail,
  );
  requireText(agentInstaller, "'--verified-agent-lock'", 'Agent installer does not use the complete committed lock owner', fail);
  requireText(agentInstaller, 'contract.digest !== pin.inventorySha256', 'Agent installer does not verify the complete lock inventory digest', fail);
  requireText(
    agentInstaller,
    'writeWindowsAgentCellDescriptor(prefix, executable, identity)',
    'npm Agent install does not bind its installed executable and tree',
    fail,
  );
  requireText(agentInstaller, 'writeWindowsAgentCellDescriptor(prefix, hermes, identity)', 'Hermes install does not bind its executable and tree', fail);
  requireText(
    installationEvidence,
    'installationInventory: installedAgentTreeInventory(prefix)',
    'Agent evidence omits the complete installed tree digest',
    fail,
  );
  requireText(agentInstaller, 'removeInstallationStaging([store]);', 'npm Agent receipt is written before installation-store cleanup', fail);
  requireText(
    agentInstaller,
    "removeInstallationStaging([uvArchive, pythonArchive, uvRoot, cache, join(prefix, 'hermes-prefetch-venv'), validationHome, gitConfig]);",
    'Hermes receipt is written before installer staging cleanup',
    fail,
  );
  const packageCleanup = agentInstaller.indexOf('removeInstallationStaging([store]);');
  const packageReceipt = agentInstaller.indexOf('writeWindowsAgentCellDescriptor(prefix, executable, identity);');
  if (packageCleanup < 0 || packageReceipt <= packageCleanup) fail('npm Agent receipt precedes cleanup settlement');
  const hermesCleanup = agentInstaller.indexOf(
    "removeInstallationStaging([uvArchive, pythonArchive, uvRoot, cache, join(prefix, 'hermes-prefetch-venv'), validationHome, gitConfig]);",
  );
  const hermesReceipt = agentInstaller.indexOf('writeWindowsAgentCellDescriptor(prefix, hermes, identity);');
  if (hermesCleanup < 0 || hermesReceipt <= hermesCleanup) fail('Hermes Agent receipt precedes cleanup settlement');
  requireText(
    installationEvidence,
    'JSON.stringify(marker.executableIdentity) !== JSON.stringify(actualExecutable)',
    'Agent evidence does not rebind installed executable bytes',
    fail,
  );
  requireText(
    agentInstaller,
    "appendFileSync(process.env.GITHUB_PATH, `${bin}\\n`, 'utf8')",
    'Agent installer does not publish the exact verified project bin',
    fail,
  );
  requireText(agentInstaller, "'--frozen-lockfile'", 'Agent installer does not freeze its dependency graph', fail);
  requireText(agentInstaller, "'--offline'", 'Agent installer does not prove offline-after-prefetch installation', fail);
  requireText(
    agentInstaller,
    "checkEnvironment[pathKey] = `${dirname(process.execPath)}${delimiter}${checkEnvironment[pathKey] ?? ''}`",
    'Agent CLI version check does not run under the published Node runtime',
    fail,
  );
  requireText(agentInstaller, 'GIT_CONFIG_GLOBAL: gitConfig', 'Hermes installer child does not pin a Sapilume-owned global git config', fail);
  requireText(
    agentInstaller,
    "writeFileSync(gitConfig, '[core]\\n\\tautocrlf = false\\n\\tlongpaths = true\\n', { flag: 'wx', mode: 0o600 })",
    'Hermes pinned global git config does not disable autocrlf and enable long paths',
    fail,
  );
  if (agentInstaller.includes('GIT_CONFIG_COUNT')) {
    fail('Hermes installer uses the env-pair git config that the pinned installer clobbers');
  }
  if (agentInstaller.includes("'-File',\n      installer")) fail('Hermes unsafe upstream installer fallback remains executable');
  requireText(agentInstaller, "'--frozen', '--offline'", 'Hermes final installation is not offline and frozen', fail);
  requireText(agentInstaller, "'fetch', '--depth=1', 'origin', `${releaseRef}:${releaseRef}`", 'Hermes runtime has no official release tag', fail);
  requireText(
    agentInstaller,
    "'rev-parse', releaseRef], gitEnvironment) !== HERMES_PIN.releaseTagObject",
    'Hermes release tag object is not authenticated',
    fail,
  );
  requireText(
    agentInstaller,
    "'rev-parse', `${releaseRef}^{}`], gitEnvironment) !== HERMES_PIN.commit",
    'Hermes release tag does not bind the frozen commit',
    fail,
  );
  requireText(
    agentInstaller,
    'versionBanner?.startsWith(`Hermes Agent v${HERMES_PIN.releaseTag.slice(1)} (`)',
    'Hermes native release version is not checked',
    fail,
  );
  requireText(
    agentInstaller,
    "run(hermes, ['plugins', 'list', '--enabled', '--user', '--json'], { ...offlineEnvironment, HERMES_HOME: validationHome })",
    'Hermes install does not settle its runtime-owned checkout fingerprint before sealing evidence',
    fail,
  );
  requireText(
    agentInstaller,
    "readFileSync(checkedFile(join(clone, '.bytecode-fingerprint')), 'utf8') !== `git:HEAD:${HERMES_PIN.commit}`",
    'Hermes runtime fingerprint is not rebound to the pinned checkout',
    fail,
  );
  requireText(
    agentInstaller,
    "environment[modulePathKey] = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')",
    'Windows PowerShell children inherit a foreign module path',
    fail,
  );
  if ((agentInstaller.match(/windowsPowerShellEnvironment\(process\.env/gu) ?? []).length !== 2) {
    fail('not every Windows PowerShell child uses the built-in module owner');
  }
  const settlementOffset = reusable.indexOf('scripts/p2-windows-cell-process-finalizer.mjs');
  const receiptOffset = reusable.indexOf('scripts/p2-windows-ci-receipt.mjs');
  if (settlementOffset < 0 || receiptOffset <= settlementOffset) fail('Windows receipt can be written before Job Object cleanup');
  requireText(reusable, '--process-cleanup-receipt', 'Windows receipt does not consume its process cleanup proof', fail);
}
