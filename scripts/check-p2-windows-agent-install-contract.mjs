import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function requireText(source, text, detail, fail) {
  if (!source.includes(text)) fail(detail);
}

export function checkP2WindowsAgentInstallContract(root, fail) {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const agentInstaller = read('scripts/install-p2-windows-agent.mjs');
  const lockedPnpm = read('scripts/run-locked-pnpm.mjs');
  const reusable = read('.github/workflows/p2-windows-reusable.yml');

  requireText(
    lockedPnpm,
    'verified Agent package fetch is allowed only for one exact global archive install',
    'Agent package fetch boundary is not exact',
    fail,
  );
  requireText(lockedPnpm, 'args[6] === `--allow-build=${name}`', 'verified Agent install does not bind build-script approval to the pinned package', fail);
  if (existsSync(join(root, 'scripts/install-p2-windows-agent.ps1'))) fail('unverified PowerShell Agent installer remains');
  requireText(reusable, 'scripts/install-p2-windows-agent.mjs', 'Windows workflow does not use the verified Agent installer owner', fail);
  requireText(reusable, "run check:p2-windows-ci '${{ inputs.suite }}'", 'Windows workflow does not forward the exact suite argument', fail);
  if (reusable.includes('run check:p2-windows-ci --')) fail('Windows workflow forwards a pnpm option delimiter into the suite owner');
  for (const contract of ['--node-archive', '--node-headers-archive', '--node-import-library']) {
    requireText(reusable, contract, `Agent installer omits ${contract}`, fail);
  }
  if (agentInstaller.includes('npm.cmd') || agentInstaller.includes('Invoke-RestMethod')) {
    fail('Agent installer retains a system npm or download-and-execute path');
  }
  if ((agentInstaller.match(/integrity: 'sha512-/gu) ?? []).length !== 5) fail('five synthetic Agent package integrity pins are not frozen');
  requireText(agentInstaller, "sha256: '74225bf244253bfa5bc2b1d16fa3bb8618e199a53d1c0344b37ab9930696d3ba'", 'Hermes installer digest is not frozen', fail);
  requireText(agentInstaller, "headers: { 'accept-encoding': 'identity' }", 'Agent installer download encoding is not byte-exact', fail);
  requireText(agentInstaller, 'receivedBytes + value.byteLength > expectedBytes', 'Agent installer buffers an unbounded download before verification', fail);
  requireText(
    agentInstaller,
    'downloaded artifact did not match its pre-pinned digest and byte count',
    'Agent installer does not verify bytes before execution',
    fail,
  );
  requireText(agentInstaller, '`--allow-build=${pin.name}`', 'Agent installer does not approve the exact pinned package build scripts', fail);
  requireText(
    agentInstaller,
    "childEnvironment[pathKey] = `${prefix}${delimiter}${childEnvironment[pathKey] ?? ''}`",
    'Agent installer pnpm child does not inherit the isolated prefix on PATH',
    fail,
  );
  requireText(
    agentInstaller,
    "checkEnvironment[pathKey] = `${dirname(process.execPath)}${delimiter}${checkEnvironment[pathKey] ?? ''}`",
    'Agent CLI version check does not run under the published Node runtime',
    fail,
  );
  requireText(agentInstaller, 'GIT_CONFIG_GLOBAL: gitConfig', 'Hermes installer child does not pin a Sapilume-owned global git config', fail);
  requireText(
    agentInstaller,
    "writeFileSync(gitConfig, '[core]\\n\\tautocrlf = false\\n', { flag: 'wx', mode: 0o600 })",
    'Hermes pinned global git config does not disable autocrlf',
    fail,
  );
  if (agentInstaller.includes('GIT_CONFIG_COUNT')) {
    fail('Hermes installer uses the env-pair git config that the pinned installer clobbers');
  }
  requireText(
    agentInstaller,
    "environment[modulePathKey] = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')",
    'Windows PowerShell children inherit a foreign module path',
    fail,
  );
  if ((agentInstaller.match(/windowsPowerShellEnvironment\(process\.env/gu) ?? []).length !== 2) {
    fail('not every Windows PowerShell child uses the built-in module owner');
  }
}
