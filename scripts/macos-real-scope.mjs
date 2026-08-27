import { createHash } from 'node:crypto';
import { posix as macosPath } from 'node:path';

const { isAbsolute, join, relative, resolve, sep } = macosPath;

const authorizationVariable = 'SAPILUME_ALLOW_MACOS_REAL_TESTS';
const digestPattern = /^sha256:[0-9a-f]{64}$/u;
const productCommitPattern = /^[0-9a-f]{40}$/u;
const labelPattern = /^com\.sapilume\.core\.test\.[a-z0-9][a-z0-9-]{7,63}$/u;
const leafPattern = /^sapilume-macos-real-[a-z0-9][a-z0-9-]{7,63}$/u;

function invalid(detail) {
  throw new Error(`MACOS_REAL_SCOPE_INVALID: ${detail}`);
}

function exactString(value, name) {
  if (typeof value !== 'string' || value.length < 1 || value.includes('\0')) invalid(`${name} is absent or invalid`);
  return value;
}

function absoluteMacosPath(value, name) {
  const path = exactString(value, name);
  if (!isAbsolute(path)) invalid(`${name} must be an absolute macOS path`);
  return resolve(path);
}

export function buildMacosRealPlan(input) {
  if (input.platform !== 'darwin') invalid('test:macos-real is supported only on macOS');
  if (!Number.isSafeInteger(input.uid) || input.uid < 0) invalid('current uid is invalid');
  const repositoryRoot = absoluteMacosPath(input.repositoryRoot, 'repositoryRoot');
  const productCommit = exactString(input.productCommit, 'productCommit');
  if (!productCommitPattern.test(productCommit)) invalid('productCommit must be one exact 40-character Git SHA');
  const nodeExecutable = absoluteMacosPath(input.nodeExecutable, 'nodeExecutable');
  const pnpmEntrypoint = absoluteMacosPath(input.pnpmEntrypoint, 'pnpmEntrypoint');
  const temporaryParent = absoluteMacosPath(input.temporaryParent, 'temporaryParent');
  const tempRoot = absoluteMacosPath(input.tempRoot, 'tempRoot');
  const relativeRoot = relative(temporaryParent, tempRoot);
  if (
    relativeRoot.length < 1 ||
    relativeRoot.includes(sep) ||
    relativeRoot === '..' ||
    relativeRoot.startsWith(`..${sep}`) ||
    !leafPattern.test(relativeRoot)
  ) {
    invalid('temporary root must be one dedicated leaf in the system temporary directory');
  }
  const launchdLabel = exactString(input.launchdLabel, 'launchdLabel');
  if (!labelPattern.test(launchdLabel)) invalid('launchd label is outside the dedicated test namespace');
  const keychainPath = join(tempRoot, 'isolated-test.keychain-db');
  const plistPath = join(tempRoot, 'Library', 'LaunchAgents', `${launchdLabel}.plist`);
  const withoutDigest = {
    schema: 'SAPILUME_MACOS_REAL_PLAN_V1',
    platform: 'darwin',
    uid: input.uid,
    repositoryRoot,
    productCommit,
    temporaryParent,
    tempRoot,
    keychainPath,
    launchdLabel,
    launchdTarget: `gui/${input.uid}/${launchdLabel}`,
    plistPath,
    logs: {
      stdoutPath: join(tempRoot, 'logs', 'core.stdout.log'),
      stderrPath: join(tempRoot, 'logs', 'core.stderr.log'),
    },
    childProcess: {
      executable: nodeExecutable,
      arguments: [pnpmEntrypoint, '--filter', '@sapilume/core', 'exec', 'vitest', 'run', '--config', 'vitest.macos-real.config.ts'],
    },
  };
  const planDigest = `sha256:${createHash('sha256')
    .update(Buffer.from(JSON.stringify(withoutDigest), 'utf8'))
    .digest('hex')}`;
  return Object.freeze({ ...withoutDigest, planDigest });
}

export function authorizeMacosRealExecution(plan, suppliedDigest, environment) {
  if (environment[authorizationVariable] !== '1') invalid(`execution requires explicit opt-in with ${authorizationVariable}=1`);
  if (typeof suppliedDigest !== 'string' || !digestPattern.test(suppliedDigest)) invalid('execution plan digest is absent or malformed');
  if (suppliedDigest !== plan.planDigest) invalid('reviewed plan digest differs from the exact execution plan');
}
