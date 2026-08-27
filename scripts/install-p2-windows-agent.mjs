import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const PACKAGE_PINS = Object.freeze({
  'claude-code': Object.freeze({
    bytes: 24_606,
    executable: 'claude.cmd',
    integrity: 'sha512-1VG6CYH/x3M58L0wNYV2yLI3IPTCic+SXFrIw9IV2OrXA4EsMFAdXArWG87GpLZMkCCLculmrtDuJlwKLsysxg==',
    name: '@anthropic-ai/claude-code',
    url: 'https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-2.1.231.tgz',
    version: '2.1.231',
  }),
  cline: Object.freeze({
    bytes: 16_984,
    executable: 'cline.cmd',
    integrity: 'sha512-3JQ5vPl8/BIyTShTpn0VDX59lbzFhGxRwYqZmAVLOPcX83ETaHbgH2fc9iJYv1pB2ChIpXQEXmFHowgz8F1GgQ==',
    name: 'cline',
    url: 'https://registry.npmjs.org/cline/-/cline-3.0.55.tgz',
    version: '3.0.55',
  }),
  codex: Object.freeze({
    bytes: 4_495,
    executable: 'codex.cmd',
    integrity: 'sha512-EQLEXecAG2ptxI7UpBMo2TR/ga5596/c/OsYF/0LoUDh5JANZ7IoGqlzBEWbuEVQ76JePIbtTW/ihCkp1a7Z3w==',
    name: '@openai/codex',
    url: 'https://registry.npmjs.org/@openai/codex/-/codex-0.147.0.tgz',
    version: '0.147.0',
  }),
  openclaw: Object.freeze({
    bytes: 19_728_152,
    executable: 'openclaw.cmd',
    integrity: 'sha512-ycF3yPcbjN6bUPeaUx6Mh6vze1hQWoD3CT/wWcmD7a8xaHHHRUaAlaq+lFxMHf1ssEgODVAwjlzYqp2twkYZ7g==',
    name: 'openclaw',
    url: 'https://registry.npmjs.org/openclaw/-/openclaw-2026.7.1-2.tgz',
    version: '2026.7.1-2',
  }),
  opencode: Object.freeze({
    bytes: 3_047,
    executable: 'opencode.cmd',
    integrity: 'sha512-J+5HFq8tf+wPBBpBpMPSNjSytF2/EkNWYfFZh4si1d9auFbQriqDyqZv+vFUsLWERfdMU32Eajwuiq3rKBvZLQ==',
    name: 'opencode-ai',
    url: 'https://registry.npmjs.org/opencode-ai/-/opencode-ai-1.18.18.tgz',
    version: '1.18.18',
  }),
});

const HERMES_PIN = Object.freeze({
  bytes: 235_757,
  commit: 'f8f43c95237ca26f935be7b2d7ec41080837457d',
  sha256: '74225bf244253bfa5bc2b1d16fa3bb8618e199a53d1c0344b37ab9930696d3ba',
  url: 'https://raw.githubusercontent.com/NousResearch/hermes-agent/f8f43c95237ca26f935be7b2d7ec41080837457d/scripts/install.ps1',
});

export function agentPackagePin(suite) {
  return PACKAGE_PINS[suite] ?? null;
}

export function hermesInstallerPin() {
  return HERMES_PIN;
}

export function verifyArtifact(bytes, expectedBytes, algorithm, expectedDigest) {
  return (
    bytes.length === expectedBytes &&
    createHash(algorithm)
      .update(bytes)
      .digest(algorithm === 'sha512' ? 'base64' : 'hex') === expectedDigest
  );
}

export function windowsPowerShellEnvironment(baseEnvironment, systemRoot, additions = {}) {
  const environment = { ...baseEnvironment, ...additions };
  const modulePathKey = Object.keys(environment).find((key) => key.toLowerCase() === 'psmodulepath') ?? 'PSModulePath';
  environment[modulePathKey] = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  return environment;
}

function fail(message) {
  throw new Error(`P2_WINDOWS_AGENT_INSTALL_FAILED: ${message}`);
}

function writeAgentCellIdentity(prefix, suite, executable, sourceIdentity) {
  writeFileSync(
    join(prefix, 'agent-cell.json'),
    `${JSON.stringify({ schema: 'P2_WINDOWS_AGENT_CELL_V1', suite, executable: realpathSync.native(executable), sourceIdentity })}\n`,
    { flag: 'wx', mode: 0o600 },
  );
}

function parseArguments(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!['--suite', '--node-archive', '--node-headers-archive', '--node-import-library'].includes(key) || value === undefined || values.has(key))
      fail('arguments are invalid');
    values.set(key, value);
  }
  if (values.size !== 4) fail('suite and verified Node artifacts are required');
  return {
    nodeArchive: resolve(values.get('--node-archive')),
    nodeHeadersArchive: resolve(values.get('--node-headers-archive')),
    nodeImportLibrary: resolve(values.get('--node-import-library')),
    suite: values.get('--suite'),
  };
}

export async function readExactResponse(response, expectedBytes) {
  const advertisedBytes = response.headers.get('content-length');
  if (advertisedBytes !== null && advertisedBytes !== String(expectedBytes)) fail('download advertised byte count did not match its pre-pinned byte count');
  if (response.body === null) fail('download response body was unavailable');
  const reader = response.body.getReader();
  const chunks = [];
  let receivedBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (receivedBytes + value.byteLength > expectedBytes) {
      await reader.cancel();
      fail('download exceeded its pre-pinned byte count');
    }
    chunks.push(Buffer.from(value));
    receivedBytes += value.byteLength;
  }
  if (receivedBytes !== expectedBytes) fail('downloaded artifact did not match its pre-pinned byte count');
  return Buffer.concat(chunks, receivedBytes);
}

async function downloadExact(url, expectedBytes, algorithm, expectedDigest) {
  const response = await fetch(url, {
    headers: { 'accept-encoding': 'identity' },
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) fail(`download failed with HTTP ${response.status}`);
  const bytes = await readExactResponse(response, expectedBytes);
  if (!verifyArtifact(bytes, expectedBytes, algorithm, expectedDigest)) fail('downloaded artifact did not match its pre-pinned digest and byte count');
  return bytes;
}

function checkedFile(path) {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) fail('installed executable is not a regular file');
  return realpathSync.native(path);
}

function run(executable, args, environment = process.env) {
  const result = spawnSync(executable, args, { cwd: REPO_ROOT, env: environment, stdio: 'inherit', windowsHide: true });
  if (result.error !== undefined || result.status !== 0) fail(result.error?.message ?? `child exited ${result.status ?? 'without status'}`);
}

async function installPackage(suite, pin, prefix, nodeArchive, nodeHeadersArchive, nodeImportLibrary) {
  const digest = pin.integrity.slice('sha512-'.length);
  const bytes = await downloadExact(pin.url, pin.bytes, 'sha512', digest);
  const archive = join(prefix, `${suite}-${pin.version}.tgz`);
  writeFileSync(archive, bytes, { flag: 'wx', mode: 0o600 });
  // pnpm refuses a global install whose bin directory is absent from its own
  // PATH, so the locked pnpm child must see the isolated prefix itself.
  const childEnvironment = { ...process.env };
  const pathKey = Object.keys(childEnvironment).find((key) => key.toLowerCase() === 'path') ?? 'Path';
  childEnvironment[pathKey] = `${prefix}${delimiter}${childEnvironment[pathKey] ?? ''}`;
  run(
    process.execPath,
    [
      join(REPO_ROOT, 'scripts', 'run-locked-pnpm.mjs'),
      '--node-archive',
      nodeArchive,
      '--node-headers-archive',
      nodeHeadersArchive,
      '--node-import-library',
      nodeImportLibrary,
      '--verified-agent-package',
      archive,
      String(pin.bytes),
      pin.integrity,
      pin.name,
      '--',
      'add',
      '--global',
      '--global-dir',
      join(prefix, 'global'),
      '--global-bin-dir',
      prefix,
      `--allow-build=${pin.name}`,
      archive,
    ],
    childEnvironment,
  );
  const executable = checkedFile(join(prefix, pin.executable));
  const powerShell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // The version check must validate the CLI under the published Node runtime,
  // never under whatever ambient Node happens to lead the host PATH.
  const checkEnvironment = windowsPowerShellEnvironment(process.env, process.env.SystemRoot ?? 'C:\\Windows', { SAPILUME_AGENT_CLI: executable });
  checkEnvironment[pathKey] = `${dirname(process.execPath)}${delimiter}${checkEnvironment[pathKey] ?? ''}`;
  run(powerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '& $env:SAPILUME_AGENT_CLI --version'], checkEnvironment);
  writeAgentCellIdentity(prefix, suite, executable, `${pin.name}@${pin.version}`);
}

async function installHermes(prefix) {
  const bytes = await downloadExact(HERMES_PIN.url, HERMES_PIN.bytes, 'sha256', HERMES_PIN.sha256);
  const installer = join(prefix, 'hermes-install.ps1');
  writeFileSync(installer, bytes, { flag: 'wx', mode: 0o600 });
  // Git for Windows defaults system-wide core.autocrlf=true, which leaves the
  // managed clone dirty before the pinned checkout. The pinned installer
  // overwrites the GIT_CONFIG_* environment triplet with its own entry, so an
  // env-pair pin never reaches the clone. GIT_CONFIG_GLOBAL survives that
  // clobber: git reads our Sapilume-owned file instead of the host's
  // ~/.gitconfig, and its core.autocrlf=false overrides the system config. Any
  // `git config --global` the installer writes lands in our file, never in the
  // host configuration.
  const gitConfig = join(prefix, 'hermes-gitconfig');
  writeFileSync(gitConfig, '[core]\n\tautocrlf = false\n', { flag: 'wx', mode: 0o600 });
  const powerShell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  run(
    powerShell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      installer,
      '-Commit',
      HERMES_PIN.commit,
      '-SkipSetup',
      '-NonInteractive',
      '-HermesHome',
      process.env.HERMES_HOME,
    ],
    windowsPowerShellEnvironment(process.env, process.env.SystemRoot ?? 'C:\\Windows', {
      GIT_CONFIG_GLOBAL: gitConfig,
    }),
  );
  const scripts = join(process.env.HERMES_HOME, 'hermes-agent', 'venv', 'Scripts');
  run(checkedFile(join(scripts, 'hermes.exe')), ['--version']);
  // Behavioral proof that the pinned global git config kept the managed clone
  // clean through the pinned checkout: any tracked-file drift (the CRLF dirt
  // class that aborts the pinned checkout) fails here. The installer's own new
  // artifacts (its untracked bin/) are not tracked-file drift.
  const cloneStatus = spawnSync('git', ['-C', join(process.env.HERMES_HOME, 'hermes-agent'), 'status', '--porcelain', '--untracked-files=no'], {
    encoding: 'utf8',
  });
  if (cloneStatus.error !== undefined || cloneStatus.status !== 0 || cloneStatus.stdout !== '') {
    fail('Hermes managed clone has tracked-file drift after the pinned checkout');
  }
  appendFileSync(process.env.GITHUB_PATH, `${scripts}\n`, 'utf8');
  writeAgentCellIdentity(prefix, 'hermes', join(scripts, 'hermes.exe'), HERMES_PIN.commit);
}

async function main() {
  if (process.platform !== 'win32' || process.env.SAPILUME_ALLOW_WINDOWS_CI !== '1') fail('requires an explicitly isolated Windows CI runner');
  requirePublishedNodeRuntime();
  const { nodeArchive, nodeHeadersArchive, nodeImportLibrary, suite } = parseArguments(process.argv.slice(2));
  if (!['claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode'].includes(suite)) fail('unknown suite');
  if (suite === 'core-lifecycle') return;
  const runnerTemp = process.env.RUNNER_TEMP;
  if (runnerTemp === undefined || process.env.GITHUB_PATH === undefined) fail('runner paths are unavailable');
  const prefix = join(runnerTemp, 'sapilume-agent-cli');
  mkdirSync(prefix, { recursive: false, mode: 0o700 });
  if (suite === 'hermes') {
    if (process.env.HERMES_HOME === undefined) fail('HERMES_HOME is unavailable');
    await installHermes(prefix);
    return;
  }
  const pin = agentPackagePin(suite);
  if (pin === null) fail('suite has no package pin');
  await installPackage(suite, pin, prefix, nodeArchive, nodeHeadersArchive, nodeImportLibrary);
  appendFileSync(process.env.GITHUB_PATH, `${prefix}\n`, 'utf8');
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
