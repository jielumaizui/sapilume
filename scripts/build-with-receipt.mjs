import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { outputClosureManifest } from './build-output-closure.mjs';

const repositoryRoot = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const receiptPath = process.env.SAPILUME_BUILD_RECEIPT_PATH;
export const requiredOutputs = [
  'apps/claude-code-connector/dist/main.js',
  'apps/cline-connector/dist/plugin.js',
  'apps/codex-connector/dist/main.js',
  'apps/control-center/dist/index.html',
  'apps/core/dist/main.js',
  ...(process.platform === 'win32'
    ? ['apps/core/dist/adapters/sqlite/database-backup-entry.js', 'apps/core/dist/adapters/sqlite/database-checkpoint-entry.js']
    : []),
  'apps/core/dist/modules/context/worker/context-worker-entry.js',
  ...(process.platform === 'win32' ? ['apps/core/dist/modules/source-evidence/worker/office-worker-entry.js'] : []),
  'apps/core/dist/development-executable/package.json',
  'apps/core/dist/development-executable/candidate/main.mjs',
  'apps/core/dist/development-executable/core/main.mjs',
  'apps/hermes-connector/dist/main.js',
  'apps/openclaw-connector/dist/plugin.js',
  'apps/opencode-connector/dist/plugin.js',
  'packages/agent-connector-bridge/build/Release/secure_files.node',
  ...(process.platform === 'win32' ? ['packages/agent-connector-bridge/build/Release/windows_office_sandbox_launcher.exe'] : []),
  'packages/agent-connector-bridge/dist/core-client.js',
  'packages/contracts/dist/agent-connector-contract.js',
];

export const runtimeProducts = [
  { product: 'claude-code-connector', kind: 'GRAPH', entries: ['apps/claude-code-connector/dist/main.js'] },
  { product: 'cline-connector', kind: 'GRAPH', entries: ['apps/cline-connector/dist/plugin.js'] },
  { product: 'codex-connector', kind: 'GRAPH', entries: ['apps/codex-connector/dist/main.js'] },
  { product: 'control-center', kind: 'GRAPH', entries: ['apps/control-center/dist/index.html'], webRoot: 'apps/control-center/dist' },
  {
    product: 'core',
    kind: 'GRAPH',
    entries: [
      'apps/core/dist/main.js',
      ...(process.platform === 'win32'
        ? ['apps/core/dist/adapters/sqlite/database-backup-entry.js', 'apps/core/dist/adapters/sqlite/database-checkpoint-entry.js']
        : []),
      'apps/core/dist/modules/context/worker/context-worker-entry.js',
      ...(process.platform === 'win32' ? ['apps/core/dist/modules/source-evidence/worker/office-worker-entry.js'] : []),
    ],
  },
  { product: 'development-executable-generation', kind: 'TREE', root: 'apps/core/dist/development-executable' },
  { product: 'hermes-connector', kind: 'GRAPH', entries: ['apps/hermes-connector/dist/main.js'] },
  { product: 'openclaw-connector', kind: 'GRAPH', entries: ['apps/openclaw-connector/dist/plugin.js'] },
  { product: 'opencode-connector', kind: 'GRAPH', entries: ['apps/opencode-connector/dist/plugin.js'] },
  {
    product: 'agent-connector-native',
    kind: 'GRAPH',
    entries: [
      'packages/agent-connector-bridge/build/Release/secure_files.node',
      ...(process.platform === 'win32' ? ['packages/agent-connector-bridge/build/Release/windows_office_sandbox_launcher.exe'] : []),
    ],
  },
  { product: 'agent-connector-bridge', kind: 'GRAPH', entries: ['packages/agent-connector-bridge/dist/core-client.js'] },
  { product: 'contracts', kind: 'GRAPH', entries: ['packages/contracts/dist/agent-connector-contract.js'] },
];

function digestBytes(parts) {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  return digest.digest('hex');
}

function repositoryInputsDigest() {
  const listed = spawnSync('git', ['-C', repositoryRoot, '-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    encoding: 'buffer',
  });
  if (listed.status !== 0) throw new Error('BUILD_RECEIPT_INPUT_ENUMERATION_FAILED');
  const paths = listed.stdout.toString('utf8').split('\0').filter(Boolean).sort();
  const parts = [];
  for (const relativePath of paths) {
    const path = resolve(repositoryRoot, relativePath);
    if (!existsSync(path)) continue;
    const metadata = lstatSync(path);
    const real = realpathSync(path);
    const repositoryRelative = relative(repositoryRoot, real);
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      repositoryRelative === '' ||
      repositoryRelative === '..' ||
      repositoryRelative.startsWith(`..${sep}`) ||
      isAbsolute(repositoryRelative)
    ) {
      throw new Error(`BUILD_RECEIPT_INPUT_INVALID: ${relativePath}`);
    }
    parts.push(`${relativePath}\0`, readFileSync(path), '\0');
  }
  return digestBytes(parts);
}

export function outputReceipts(root = repositoryRoot) {
  return outputClosureManifest(root, runtimeProducts);
}

export function sameOutputs(expected, root = repositoryRoot) {
  if (!Array.isArray(expected) || expected.length !== runtimeProducts.length) return false;
  try {
    return JSON.stringify(outputReceipts(root)) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

export function canReuseReceipt(receipt, inputDigest, root = repositoryRoot) {
  return receipt?.schema === 'SAPILUME_BUILD_RECEIPT_V2' && receipt.inputDigest === inputDigest && sameOutputs(receipt.outputs, root);
}

function run() {
  const inputDigest = repositoryInputsDigest();
  if (typeof receiptPath === 'string' && existsSync(receiptPath)) {
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    if (canReuseReceipt(receipt, inputDigest)) {
      process.stdout.write('SAPILUME_BUILD_RECEIPT_REUSED\n');
      return;
    }
  }

  const pnpmEntrypoint = process.env.npm_execpath;
  if (typeof pnpmEntrypoint !== 'string' || !isAbsolute(pnpmEntrypoint)) {
    throw new Error('BUILD_RECEIPT_PNPM_ENTRYPOINT_MISSING');
  }
  for (const [executable, argumentsList] of [
    [process.execPath, [pnpmEntrypoint, '-r', 'build']],
    [process.execPath, [join(repositoryRoot, 'scripts', 'build-development-executable-generation.mjs')]],
  ]) {
    const result = spawnSync(executable, argumentsList, { cwd: repositoryRoot, env: process.env, stdio: 'inherit' });
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }

  if (typeof receiptPath === 'string') {
    if (!isAbsolute(receiptPath)) throw new Error('BUILD_RECEIPT_PATH_NOT_ABSOLUTE');
    const parent = realpathSync(dirname(receiptPath));
    if (!lstatSync(parent).isDirectory()) throw new Error('BUILD_RECEIPT_PARENT_INVALID');
    const temporary = join(parent, `.sapilume-build-receipt-${randomUUID()}`);
    writeFileSync(
      temporary,
      `${JSON.stringify({
        schema: 'SAPILUME_BUILD_RECEIPT_V2',
        inputDigest,
        outputs: outputReceipts(),
      })}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    renameSync(temporary, receiptPath);
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) run();
