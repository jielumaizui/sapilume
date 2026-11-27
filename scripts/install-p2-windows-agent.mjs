import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';
import { writeWindowsAgentCellDescriptor } from './p2-windows-agent-installation-evidence.mjs';
import { readAgentLockInventory } from './p2-windows-agent-inventory.mjs';
import { copyAgentPatchFiles, verifyInstalledAgentPatches } from './p2-windows-agent-patches.mjs';
import { WINDOWS_CI_SUITES } from './p2-windows-ci-contract.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const PACKAGE_PINS = Object.freeze({
  cline: Object.freeze({
    executable: 'cline.cmd',
    inventorySha256: '7ac773c760753e25194ceda5945bfe29e5db3d8dbdc3f57f0f3264ce967c411b',
  }),
  codex: Object.freeze({
    executable: 'codex.cmd',
    inventorySha256: '5a081bc320d1b22bdc2300b5b087dc300e8d46ca329e9ba8878a111689b77bf8',
  }),
  openclaw: Object.freeze({
    executable: 'openclaw.cmd',
    inventorySha256: '8b22b03fc21858ef9f72941e341b7b926ce1b792c7aaeb60964f9e83163c5cc0',
  }),
  opencode: Object.freeze({
    executable: 'opencode.cmd',
    inventorySha256: '083e2cd5f6d9e7ef1481906d8fe1410e99315ca11ad27719ba3e5b7ffe30be6c',
  }),
});

const CLAUDE_NATIVE_PIN = Object.freeze({
  binary: Object.freeze({
    bytes: 307_186_848,
    sha256: '99dbf97ef1b03ca94db818977bfc0970889bb5bbe6e981405a55f225d0fbf603',
    url: 'https://downloads.claude.ai/claude-code-releases/2.1.231/win32-x64/claude.exe',
  }),
  commit: 'bbff368ec698dbfacfcc9caae5eca91c30f299c3',
  executable: 'claude.exe',
  manifest: Object.freeze({
    bytes: 2_025,
    sha256: '670096acfde2def2e5b71178908e40983bf6e3cb6155300ee4a669a5768d3e43',
    url: 'https://downloads.claude.ai/claude-code-releases/2.1.231/manifest.json',
  }),
  signer: 'CN="Anthropic, PBC"',
  version: '2.1.231',
});
const CLAUDE_NATIVE_INVENTORY_SHA256 = 'ee278da49e88fa9ad3085b37371ff070bab615d05eba2578b2ff3783b65e04fb';

const HERMES_PIN = Object.freeze({
  releaseTag: 'v0.22.0',
  releaseTagObject: '84094bd903791c35867605e28e25075baa293adc',
  commit: 'e06df9c2eae6901f4c88f464e0ae6e753c0428b8',
  tree: 'db5008d95cf6ae7db6363978864fb2520bf44393',
  repository: 'https://github.com/NousResearch/hermes-agent.git',
  pyprojectSha256: '62541c282d5d4b1c4b43c02f3072477597ef024b28a3d1bd3acadd29934f050d',
  uvLockSha256: '7f337b67943cbb287651761c8b40a2d8e1e595b5aff47dd7deb2683717c3be41',
  uv: Object.freeze({
    bytes: 24_928_660,
    sha256: '4e1278ede866be6c0bf32d2f466cc6de7a9fb399ecf20c9ce2d186e52424be47',
    url: 'https://github.com/astral-sh/uv/releases/download/0.11.26/uv-x86_64-pc-windows-msvc.zip',
    version: '0.11.26',
  }),
  python: Object.freeze({
    bytes: 23_229_838,
    sha256: 'dce851f280b986764037bd952d40819e94ccceb08ac914004123f43ce17f4095',
    url: [
      'https://github.com/astral-sh/python-build-standalone/releases/download/20261013/',
      'cpython-3.14.8%2B20261013-x86_64-pc-windows-msvc-install_only_stripped.tar.gz',
    ].join(''),
    version: '3.14.8',
  }),
});
const HERMES_INVENTORY_SHA256 = '981bbebe0d898f6ad58ca1981bdb522c0439167c3fb039a4f97503c3692bd266';

export function agentPackagePin(suite) {
  return PACKAGE_PINS[suite] ?? null;
}

export function claudeNativePin() {
  return CLAUDE_NATIVE_PIN;
}

export function hermesFrozenPin() {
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

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function claudeNativeInventory() {
  const inventory = { schema: 'P2_WINDOWS_CLAUDE_NATIVE_INVENTORY_V1', suite: 'claude-code', ...CLAUDE_NATIVE_PIN };
  const bytes = Buffer.from(`${JSON.stringify(inventory)}\n`, 'utf8');
  return Object.freeze({ bytes, digest: sha256(bytes) });
}

export function hermesFrozenInventory() {
  const bytes = Buffer.from(`${JSON.stringify({ schema: 'P2_WINDOWS_HERMES_INVENTORY_V1', suite: 'hermes', ...HERMES_PIN })}\n`, 'utf8');
  return Object.freeze({ bytes, digest: sha256(bytes) });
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

const DOWNLOAD_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_DOWNLOAD_REDIRECTS = 5;
const DOWNLOAD_CONNECTION_BUDGET_MS = 30_000;
const DOWNLOAD_MINIMUM_BYTES_PER_SECOND = 512 * 1024;
const DOWNLOAD_TIMEOUT_CEILING_MS = 12 * 60_000;

export function pinnedArtifactDownloadTimeoutMs(expectedBytes) {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) fail('download byte count was invalid');
  const transferBudgetMs = Math.ceil((expectedBytes / DOWNLOAD_MINIMUM_BYTES_PER_SECOND) * 1_000);
  return Math.min(DOWNLOAD_CONNECTION_BUDGET_MS + transferBudgetMs, DOWNLOAD_TIMEOUT_CEILING_MS);
}

function failDownloadTransport(error) {
  if (error instanceof Error && error.message.startsWith('P2_WINDOWS_AGENT_INSTALL_FAILED:')) throw error;
  const detail = error?.cause?.code ?? error?.code ?? error?.message;
  fail(`download transport failed${detail ? ` (${detail})` : ''}`);
}

export async function fetchPinnedArtifactResponse(url, signal, fetchImplementation = fetch) {
  if (!(signal instanceof AbortSignal)) fail('download deadline signal was invalid');
  let current;
  try {
    current = new URL(url);
  } catch {
    fail('download URL was invalid');
  }
  if (current.protocol !== 'https:') fail('download URL must use HTTPS');

  for (let redirects = 0; ; redirects += 1) {
    let response;
    try {
      response = await fetchImplementation(current, {
        headers: { 'accept-encoding': 'identity' },
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      failDownloadTransport(error);
    }
    if (!DOWNLOAD_REDIRECT_STATUSES.has(response.status)) return response;
    if (redirects >= MAX_DOWNLOAD_REDIRECTS) {
      await response.body?.cancel();
      fail('download exceeded its redirect limit');
    }
    const location = response.headers.get('location');
    if (location === null) {
      await response.body?.cancel();
      fail('download redirect omitted its location');
    }
    let next;
    try {
      next = new URL(location, current);
    } catch {
      await response.body?.cancel();
      fail('download redirect URL was invalid');
    }
    if (next.protocol !== 'https:') {
      await response.body?.cancel();
      fail('download redirect must use HTTPS');
    }
    await response.body?.cancel();
    current = next;
  }
}

export function expectedWindowsAgentCellIdentity(suite) {
  const pin = agentPackagePin(suite);
  if (pin !== null) {
    const contract = readAgentLockInventory(suite);
    if (contract.digest !== pin.inventorySha256) fail('npm Agent complete lock inventory drifted');
    return Object.freeze({
      suite,
      executable: pin.executable,
      sourceIdentity: `${contract.inventory.root.name}@${contract.inventory.root.version}`,
      inventoryDigest: contract.digest,
    });
  }
  if (suite === 'claude-code') {
    return Object.freeze({
      suite,
      executable: CLAUDE_NATIVE_PIN.executable,
      sourceIdentity: `Anthropic/claude-code@${CLAUDE_NATIVE_PIN.version}`,
      inventoryDigest: CLAUDE_NATIVE_INVENTORY_SHA256,
    });
  }
  if (suite === 'hermes') {
    return Object.freeze({ suite, executable: 'hermes.exe', sourceIdentity: HERMES_PIN.commit, inventoryDigest: HERMES_INVENTORY_SHA256 });
  }
  fail('suite has no Agent cell identity');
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
  if (advertisedBytes !== null && advertisedBytes !== String(expectedBytes)) {
    await response.body?.cancel();
    fail('download advertised byte count did not match its pre-pinned byte count');
  }
  if (response.body === null) fail('download response body was unavailable');
  const reader = response.body.getReader();
  const chunks = [];
  let receivedBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (receivedBytes + value.byteLength > expectedBytes) {
        fail('download exceeded its pre-pinned byte count');
      }
      chunks.push(Buffer.from(value));
      receivedBytes += value.byteLength;
    }
    if (receivedBytes !== expectedBytes) fail('downloaded artifact did not match its pre-pinned byte count');
    return Buffer.concat(chunks, receivedBytes);
  } catch (error) {
    try {
      await reader.cancel();
    } catch (cleanupError) {
      if (cleanupError !== error) throw new AggregateError([error, cleanupError], 'download failed and response cancellation failed');
    }
    failDownloadTransport(error);
  } finally {
    reader.releaseLock();
  }
}

async function downloadExact(url, expectedBytes, algorithm, expectedDigest) {
  const response = await fetchPinnedArtifactResponse(url, AbortSignal.timeout(pinnedArtifactDownloadTimeoutMs(expectedBytes)));
  if (!response.ok) {
    await response.body?.cancel();
    fail(`download failed with HTTP ${response.status}`);
  }
  const bytes = await readExactResponse(response, expectedBytes);
  if (!verifyArtifact(bytes, expectedBytes, algorithm, expectedDigest)) fail('downloaded artifact did not match its pre-pinned digest and byte count');
  return bytes;
}

async function downloadExactToFile(url, output, expectedBytes, expectedSha256) {
  const response = await fetchPinnedArtifactResponse(url, AbortSignal.timeout(pinnedArtifactDownloadTimeoutMs(expectedBytes)));
  if (!response.ok) {
    await response.body?.cancel();
    fail(`download failed with HTTP ${response.status}`);
  }
  const advertisedBytes = response.headers.get('content-length');
  if (advertisedBytes !== null && advertisedBytes !== String(expectedBytes)) {
    await response.body?.cancel();
    fail('download advertised byte count did not match its pre-pinned byte count');
  }
  if (response.body === null) fail('download response body was unavailable');
  const reader = response.body.getReader();
  let descriptor;
  let receivedBytes = 0;
  try {
    descriptor = openSync(output, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const digest = createHash('sha256');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (receivedBytes + value.byteLength > expectedBytes) {
        fail('download exceeded its pre-pinned byte count');
      }
      const chunk = Buffer.from(value);
      writeFileSync(descriptor, chunk);
      digest.update(chunk);
      receivedBytes += chunk.length;
    }
    if (receivedBytes !== expectedBytes || digest.digest('hex') !== expectedSha256) {
      fail('downloaded artifact did not match its pre-pinned digest and byte count');
    }
    fsyncSync(descriptor);
  } catch (error) {
    const failures = [error];
    const cleanups = [() => reader.cancel()];
    if (descriptor !== undefined)
      cleanups.push(
        () => closeSync(descriptor),
        () => rmSync(output, { force: true }),
      );
    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch (cleanupError) {
        if (cleanupError !== error) failures.push(cleanupError);
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'download failed and resource cleanup was incomplete');
    failDownloadTransport(error);
  } finally {
    reader.releaseLock();
  }
  closeSync(descriptor);
}

function checkedFile(path) {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) fail('installed executable is not a regular file');
  return realpathSync.native(path);
}

function removeInstallationStaging(paths) {
  const failures = [];
  for (const path of paths) {
    try {
      rmSync(path, { recursive: true, force: true });
      if (existsSync(path)) fail('Agent installation staging cleanup did not settle');
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Agent installation staging cleanup failed');
}

function run(executable, args, environment = process.env) {
  const result = spawnSync(executable, args, { cwd: REPO_ROOT, env: environment, stdio: 'inherit', windowsHide: true });
  if (result.error !== undefined || result.status !== 0) fail(result.error?.message ?? `child exited ${result.status ?? 'without status'}`);
}

async function installPackage(suite, pin, prefix, nodeArchive, nodeHeadersArchive, nodeImportLibrary) {
  const contract = readAgentLockInventory(suite);
  const identity = expectedWindowsAgentCellIdentity(suite);
  if (contract.digest !== identity.inventoryDigest || pin.executable !== identity.executable) fail('npm Agent cell identity drifted');
  const project = join(prefix, 'npm-agent-project');
  const store = join(prefix, 'pnpm-store');
  mkdirSync(project, { mode: 0o700 });
  writeFileSync(join(project, 'package.json'), contract.manifestBytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(project, 'pnpm-lock.yaml'), contract.lockfileBytes, { flag: 'wx', mode: 0o600 });
  copyAgentPatchFiles(contract, project);
  writeFileSync(join(prefix, 'agent-inventory.json'), contract.bytes, { flag: 'wx', mode: 0o600 });
  const childEnvironment = { ...process.env };
  const pathKey = Object.keys(childEnvironment).find((key) => key.toLowerCase() === 'path') ?? 'Path';
  const lockedPnpm = join(REPO_ROOT, 'scripts', 'run-locked-pnpm.mjs');
  const common = [
    lockedPnpm,
    '--node-archive',
    nodeArchive,
    '--node-headers-archive',
    nodeHeadersArchive,
    '--node-import-library',
    nodeImportLibrary,
    '--verified-agent-lock',
    suite,
    contract.digest,
  ];
  run(
    process.execPath,
    [...common, 'fetch', 'fetch', '--prod', '--frozen-lockfile', '--ignore-workspace', '--dir', project, '--store-dir', store],
    childEnvironment,
  );
  run(
    process.execPath,
    [...common, 'install', 'install', '--prod', '--frozen-lockfile', '--ignore-workspace', '--dir', project, '--store-dir', store, '--offline'],
    childEnvironment,
  );
  verifyInstalledAgentPatches(contract, project);
  const bin = join(project, 'node_modules', '.bin');
  const executable = checkedFile(join(bin, pin.executable));
  const powerShell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // The version check must validate the CLI under the published Node runtime,
  // never under whatever ambient Node happens to lead the host PATH.
  const checkEnvironment = windowsPowerShellEnvironment(process.env, process.env.SystemRoot ?? 'C:\\Windows', { SAPILUME_AGENT_CLI: executable });
  checkEnvironment[pathKey] = `${dirname(process.execPath)}${delimiter}${checkEnvironment[pathKey] ?? ''}`;
  run(powerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '& $env:SAPILUME_AGENT_CLI --version'], checkEnvironment);
  removeInstallationStaging([store]);
  appendFileSync(process.env.GITHUB_PATH, `${bin}\n`, 'utf8');
  writeWindowsAgentCellDescriptor(prefix, executable, identity);
}

function output(executable, args, environment = process.env, cwd = REPO_ROOT) {
  const result = spawnSync(executable, args, { cwd, encoding: 'utf8', env: environment, windowsHide: true });
  if (result.error !== undefined || result.status !== 0) fail(result.error?.message ?? `child exited ${result.status ?? 'without status'}`);
  return result.stdout.trim();
}

function withoutAmbientResolvers(environment, additions) {
  const exact = { ...environment };
  for (const key of Object.keys(exact)) {
    if (/^(?:UV|PIP|PDM|POETRY)_(?:INDEX|EXTRA_INDEX|DEFAULT_INDEX|FIND_LINKS|CONFIG_FILE|NO_INDEX)/iu.test(key)) delete exact[key];
  }
  return { ...exact, ...additions };
}

async function installClaude(prefix) {
  const inventory = claudeNativeInventory();
  const identity = expectedWindowsAgentCellIdentity('claude-code');
  if (inventory.digest !== identity.inventoryDigest) fail('Claude native inventory drifted');
  const manifestBytes = await downloadExact(CLAUDE_NATIVE_PIN.manifest.url, CLAUDE_NATIVE_PIN.manifest.bytes, 'sha256', CLAUDE_NATIVE_PIN.manifest.sha256);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const platform = manifest.platforms?.['win32-x64'];
  if (
    manifest.version !== CLAUDE_NATIVE_PIN.version ||
    manifest.commit !== CLAUDE_NATIVE_PIN.commit ||
    platform?.binary !== CLAUDE_NATIVE_PIN.executable ||
    platform?.checksum !== CLAUDE_NATIVE_PIN.binary.sha256 ||
    platform?.size !== CLAUDE_NATIVE_PIN.binary.bytes
  ) {
    fail('Claude release manifest does not bind the pinned Windows x64 binary');
  }
  writeFileSync(join(prefix, 'claude-manifest.json'), manifestBytes, { flag: 'wx', mode: 0o600 });
  const executable = join(prefix, CLAUDE_NATIVE_PIN.executable);
  await downloadExactToFile(CLAUDE_NATIVE_PIN.binary.url, executable, CLAUDE_NATIVE_PIN.binary.bytes, CLAUDE_NATIVE_PIN.binary.sha256);
  const powerShell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const signature = spawnSync(
    powerShell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        '$signature = Get-AuthenticodeSignature -LiteralPath $env:SAPILUME_AGENT_CLI;',
        '[pscustomobject]@{ Status = [string]$signature.Status;',
        'Subject = [string]$signature.SignerCertificate.Subject } | ConvertTo-Json -Compress',
      ].join(' '),
    ],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: windowsPowerShellEnvironment(process.env, process.env.SystemRoot ?? 'C:\\Windows', { SAPILUME_AGENT_CLI: executable }),
      windowsHide: true,
    },
  );
  if (signature.error !== undefined || signature.status !== 0) fail('Claude Authenticode verification could not run');
  const signatureResult = JSON.parse(signature.stdout.trim());
  if (signatureResult.Status !== 'Valid' || !signatureResult.Subject.includes(CLAUDE_NATIVE_PIN.signer)) {
    fail('Claude Windows binary does not have the pinned valid Anthropic signature');
  }
  run(checkedFile(executable), ['--version']);
  writeFileSync(join(prefix, 'agent-inventory.json'), inventory.bytes, { flag: 'wx', mode: 0o600 });
  appendFileSync(process.env.GITHUB_PATH, `${prefix}\n`, 'utf8');
  writeWindowsAgentCellDescriptor(prefix, executable, identity);
}

async function installHermes(prefix) {
  const inventory = hermesFrozenInventory();
  const identity = expectedWindowsAgentCellIdentity('hermes');
  if (inventory.digest !== identity.inventoryDigest) fail('Hermes frozen inventory drifted');
  const gitConfig = join(prefix, 'hermes-gitconfig');
  writeFileSync(gitConfig, '[core]\n\tautocrlf = false\n\tlongpaths = true\n', { flag: 'wx', mode: 0o600 });
  const gitEnvironment = withoutAmbientResolvers(process.env, { GIT_CONFIG_GLOBAL: gitConfig });
  const gitConfiguration = ['-c', 'core.autocrlf=false', '-c', 'core.longpaths=true'];
  const clone = join(prefix, 'hermes-agent');
  // The native runtime derives its version from the official release tag.
  run('git', [...gitConfiguration, 'init', clone], gitEnvironment);
  run('git', ['-C', clone, ...gitConfiguration, 'remote', 'add', 'origin', HERMES_PIN.repository], gitEnvironment);
  const releaseRef = `refs/tags/${HERMES_PIN.releaseTag}`;
  run('git', ['-C', clone, ...gitConfiguration, 'fetch', '--depth=1', 'origin', `${releaseRef}:${releaseRef}`], gitEnvironment);
  if (output('git', ['-C', clone, 'rev-parse', releaseRef], gitEnvironment) !== HERMES_PIN.releaseTagObject) fail('Hermes release tag object drifted');
  if (output('git', ['-C', clone, 'rev-parse', `${releaseRef}^{}`], gitEnvironment) !== HERMES_PIN.commit) fail('Hermes release tag commit drifted');
  run('git', ['-C', clone, ...gitConfiguration, 'checkout', '--detach', HERMES_PIN.commit], gitEnvironment);
  if (output('git', ['-C', clone, 'rev-parse', 'HEAD'], gitEnvironment) !== HERMES_PIN.commit) fail('Hermes checkout commit drifted');
  if (output('git', ['-C', clone, 'rev-parse', 'HEAD^{tree}'], gitEnvironment) !== HERMES_PIN.tree) fail('Hermes checkout tree drifted');
  if (sha256(readFileSync(join(clone, 'pyproject.toml'))) !== HERMES_PIN.pyprojectSha256) fail('Hermes pyproject drifted');
  if (sha256(readFileSync(join(clone, 'uv.lock'))) !== HERMES_PIN.uvLockSha256) fail('Hermes uv.lock drifted');

  const uvArchive = join(prefix, 'uv.zip');
  const pythonArchive = join(prefix, 'python.tar.gz');
  await downloadExactToFile(HERMES_PIN.uv.url, uvArchive, HERMES_PIN.uv.bytes, HERMES_PIN.uv.sha256);
  await downloadExactToFile(HERMES_PIN.python.url, pythonArchive, HERMES_PIN.python.bytes, HERMES_PIN.python.sha256);
  const uvRoot = join(prefix, 'hermes-uv');
  const pythonRoot = join(prefix, 'hermes-python');
  mkdirSync(uvRoot, { mode: 0o700 });
  mkdirSync(pythonRoot, { mode: 0o700 });
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  run(tar, ['-xf', uvArchive, '-C', uvRoot]);
  run(tar, ['-xf', pythonArchive, '-C', pythonRoot]);
  const uv = checkedFile(join(uvRoot, 'uv.exe'));
  const python = checkedFile(join(pythonRoot, 'python', 'python.exe'));
  if (output(uv, ['--version']) !== `uv ${HERMES_PIN.uv.version} (396ef7ce4 2026-06-30 x86_64-pc-windows-msvc)`) fail('Hermes uv runtime drifted');
  if (output(python, ['--version']) !== `Python ${HERMES_PIN.python.version}`) fail('Hermes Python runtime drifted');

  const cache = join(prefix, 'hermes-uv-cache');
  const baseUvEnvironment = withoutAmbientResolvers(process.env, {
    UV_CACHE_DIR: cache,
    UV_DEFAULT_INDEX: 'https://pypi.org/simple',
    UV_NO_PROGRESS: '1',
    UV_PYTHON: python,
    UV_PYTHON_DOWNLOADS: 'never',
  });
  run(uv, ['sync', '--project', clone, '--extra', 'all', '--frozen', '--python', python], {
    ...baseUvEnvironment,
    UV_PROJECT_ENVIRONMENT: join(prefix, 'hermes-prefetch-venv'),
  });
  const venv = join(clone, 'venv');
  const offlineEnvironment = { ...baseUvEnvironment, UV_OFFLINE: '1', UV_PROJECT_ENVIRONMENT: venv };
  run(uv, ['sync', '--project', clone, '--extra', 'all', '--frozen', '--offline', '--python', python], offlineEnvironment);
  const scripts = join(venv, 'Scripts');
  const hermes = checkedFile(join(scripts, 'hermes.exe'));
  const validationHome = join(prefix, 'hermes-validation-home');
  const versionBanner = output(hermes, ['--version'], { ...offlineEnvironment, HERMES_HOME: validationHome }).split(/\r?\n/u, 1)[0];
  if (!versionBanner?.startsWith(`Hermes Agent v${HERMES_PIN.releaseTag.slice(1)} (`)) fail('Hermes native release version drifted');
  run(hermes, ['plugins', 'list', '--enabled', '--user', '--json'], { ...offlineEnvironment, HERMES_HOME: validationHome });
  if (readFileSync(checkedFile(join(clone, '.bytecode-fingerprint')), 'utf8') !== `git:HEAD:${HERMES_PIN.commit}`) {
    fail('Hermes runtime fingerprint does not bind the pinned checkout');
  }
  const cloneStatus = spawnSync('git', ['-C', clone, 'status', '--porcelain', '--untracked-files=no'], {
    encoding: 'utf8',
    env: gitEnvironment,
  });
  if (cloneStatus.error !== undefined || cloneStatus.status !== 0 || cloneStatus.stdout !== '') {
    fail('Hermes managed clone has tracked-file drift after the pinned checkout');
  }
  writeFileSync(join(prefix, 'agent-inventory.json'), inventory.bytes, { flag: 'wx', mode: 0o600 });
  removeInstallationStaging([uvArchive, pythonArchive, uvRoot, cache, join(prefix, 'hermes-prefetch-venv'), validationHome, gitConfig]);
  appendFileSync(process.env.GITHUB_PATH, `${scripts}\n`, 'utf8');
  writeWindowsAgentCellDescriptor(prefix, hermes, identity);
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.env.SAPILUME_ALLOW_WINDOWS_CI !== '1') {
    fail('requires an explicitly isolated Windows x64 CI runner');
  }
  requirePublishedNodeRuntime();
  const { nodeArchive, nodeHeadersArchive, nodeImportLibrary, suite } = parseArguments(process.argv.slice(2));
  if (!WINDOWS_CI_SUITES.includes(suite)) fail('unknown suite');
  if (suite === 'core-lifecycle') return;
  const runnerTemp = process.env.RUNNER_TEMP;
  if (runnerTemp === undefined || process.env.GITHUB_PATH === undefined) fail('runner paths are unavailable');
  const prefix = join(runnerTemp, 'sapilume-agent-cli');
  mkdirSync(prefix, { recursive: false, mode: 0o700 });
  try {
    if (suite === 'claude-code') {
      await installClaude(prefix);
      return;
    }
    if (suite === 'hermes') {
      if (process.env.HERMES_HOME === undefined) fail('HERMES_HOME is unavailable');
      await installHermes(prefix);
      return;
    }
    const pin = agentPackagePin(suite);
    if (pin === null) fail('suite has no package pin');
    await installPackage(suite, pin, prefix, nodeArchive, nodeHeadersArchive, nodeImportLibrary);
  } catch (error) {
    try {
      removeInstallationStaging([prefix]);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Agent installation failed and its directory cleanup was incomplete');
    }
    throw error;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
