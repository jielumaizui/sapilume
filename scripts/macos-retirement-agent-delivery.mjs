import { spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { macosRetirementAgents } from './macos-retirement-locks/agents.mjs';
import { approvedRegularArtifact, sha256File } from './node-toolchain-archive.mjs';

const target = 'darwin-arm64';
const codexTarget = 'aarch64-apple-darwin';
const codexCommand = `node_modules/@openai/codex/vendor/${codexTarget}/bin/codex`;
const schema = 'SAPILUME_MACOS_NATIVE_RETIREMENT_DELIVERY_V1';
const receiptName = 'sapilume-native-delivery.json';

function fail(detail) {
  throw new Error(`MACOS_NATIVE_DELIVERY_INVALID: ${detail}`);
}

function run(command, args, { cwd, env, capture = false }) {
  const result = spawnSync(command, args, { cwd, env, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8' });
  if (result.error || result.status !== 0) fail(`${basename(command)} ${args[0]} failed (${result.error?.message ?? result.signal ?? result.status})`);
  return result.stdout?.trim();
}

function newDirectory(path) {
  const absolute = resolve(path);
  const direct = join(realpathSync.native(dirname(absolute)), basename(absolute));
  mkdirSync(direct, { mode: 0o700 });
  return direct;
}

function containedFile(root, path) {
  if (typeof path !== 'string' || isAbsolute(path) || path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    fail('invalid package-relative path');
  }
  const actual = realpathSync.native(join(root, path));
  const child = relative(realpathSync.native(root), actual);
  if (child === '' || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child) || !lstatSync(actual).isFile()) {
    fail('package path escapes the installation');
  }
  return actual;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function patchPath(agent) {
  return join(import.meta.dirname, 'macos-retirement-locks', `${agent}-${macosRetirementAgents[agent].version}.patch`);
}

function hermesRuntimeFiles(payload, source) {
  const { runtime } = readJson(join(payload, 'manifest.json'));
  const files = ['manifest.json', `${runtime.repoDir}/install-stamp.json`, runtime.commands.hermes, runtime.storePython];
  for (const [, path] of readFileSync(patchPath('hermes'), 'utf8').matchAll(/^\+\+\+ b\/(?!tests\/)(.+\.py)$/gmu)) {
    const patched = `${runtime.repoDir}/${path}`;
    if (source !== undefined && sha256File(join(source, path)) !== sha256File(containedFile(payload, patched))) fail(`Hermes payload source differs: ${path}`);
    files.push(patched);
    const cache = `${dirname(patched)}/__pycache__`;
    for (const name of readdirSync(join(payload, cache))) {
      if (name.startsWith(`${basename(path, '.py')}.`) && name.endsWith('.pyc')) files.push(`${cache}/${name}`);
    }
  }
  return Object.fromEntries(files.sort().map((path) => [path, sha256File(containedFile(payload, path))]));
}

function buildCodex(source, vendorArchive, output, artifact, pin, env) {
  const rust = join(source, 'codex-rs');
  const build = { cwd: rust, env: { ...env, CARGO_TARGET_DIR: resolve(env.CARGO_TARGET_DIR ?? join(output, 'cargo-target')) } };
  if (!run('cargo', ['--version'], { ...build, capture: true }).startsWith('cargo 1.99.1 ')) fail('Codex requires Rust 1.99.1');
  // The release archive stamps workspace versions before the published Rust workflow updates the lock.
  run('cargo', ['update', '--workspace'], build);
  if (sha256File(join(rust, 'Cargo.lock')) !== pin.releaseLockSha256) fail('Codex release lock differs after the workspace update');
  run('cargo', ['build', '--locked', '--release', '-p', 'codex-cli', '--bin', 'codex'], build);
  const vendor = newDirectory(join(output, 'upstream-vendor'));
  run('/usr/bin/tar', ['-xzf', vendorArchive, '-C', vendor], build);
  const targetRoot = join(vendor, 'package', 'vendor', codexTarget);
  const definition = readJson(join(targetRoot, 'codex-package.json'));
  if (definition.target !== codexTarget || definition.version !== pin.version || definition.entrypoint !== 'bin/codex') fail('Codex vendor layout differs');
  const executable = containedFile(targetRoot, definition.entrypoint);
  copyFileSync(join(build.env.CARGO_TARGET_DIR, 'release', 'codex'), executable);
  run('/usr/bin/strip', ['-S', '-x', executable], build);
  run('/usr/bin/codesign', ['--force', '--sign', '-', executable], build);
  run(
    'python3',
    [
      join(source, 'codex-cli/scripts/build_npm_package.py'),
      '--package',
      'codex-darwin-arm64',
      '--release-version',
      pin.version,
      '--vendor-src',
      join(vendor, 'package', 'vendor'),
      '--pack-output',
      artifact,
    ],
    build,
  );
  return { executableSha256: sha256File(executable) };
}

function buildHermes(source, output, artifact, pin, env) {
  const settings = { cwd: source, env };
  run('/usr/bin/git', ['init', '--quiet'], settings);
  run('/usr/bin/git', ['add', '-A'], settings);
  run(
    '/usr/bin/git',
    ['-c', 'user.name=Sapilume Packages', '-c', 'user.email=packages@sapilume.invalid', 'commit', '--quiet', '-m', 'Build Hermes with native retirement'],
    {
      ...settings,
      env: { ...env, GIT_AUTHOR_DATE: '2026-11-28T00:00:00Z', GIT_COMMITTER_DATE: '2026-11-28T00:00:00Z' },
    },
  );
  const payload = join(output, 'payload');
  run(
    'python3',
    [
      '-S',
      '-B',
      'scripts/bundles/native_build.py',
      '--source',
      source,
      '--work',
      join(output, 'native-build'),
      '--cache',
      resolve(env.SAPILUME_HERMES_BUNDLE_CACHE ?? join(output, 'native-cache')),
      '--out',
      payload,
      '--ref',
      'HEAD',
    ],
    settings,
  );
  const manifest = readJson(join(payload, 'manifest.json'));
  const commit = run('/usr/bin/git', ['rev-parse', 'HEAD'], { ...settings, capture: true });
  if (manifest.ref !== commit || manifest.runtime.repoDir !== 'hermes-agent') fail('Hermes payload does not bind the patched checkout');
  run(
    'python3',
    [
      'scripts/write_install_stamp.py',
      '--output',
      join(payload, manifest.runtime.repoDir, 'install-stamp.json'),
      '--commit',
      commit,
      '--base-version',
      pin.version,
      '--distance',
      '0',
      '--update-mechanism',
      'external',
      '--runtime-dir',
      '..',
    ],
    { ...settings, env: { ...env, HERMES_BUILD_COMMIT: '', HERMES_DESKTOP_VARIANT: 'runtime', HERMES_PAYLOAD_TAG: `v${pin.version}` } },
  );
  const runtimeFiles = hermesRuntimeFiles(payload, source);
  run('/usr/bin/tar', ['-czf', artifact, '-C', payload, '.'], settings);
  return { runtimeFiles };
}

function identity(agent) {
  const pin = macosRetirementAgents[agent];
  return {
    schema,
    agent,
    target,
    version: pin.version,
    upstreamCommit: pin.upstreamCommit,
    sourceSha256: pin.source.sha256,
    patchSha256: pin.patchSha256,
    ...(pin.vendor === undefined ? {} : { vendorSha256: pin.vendor.sha256, releaseLockSha256: pin.releaseLockSha256 }),
  };
}

function assertIdentity(data, agent) {
  for (const [key, value] of Object.entries(identity(agent))) {
    if (data[key] !== value) fail(`${agent} ${key} differs from its delivery pin`);
  }
}

function build(agent, outputPath, sourcePath, vendorPath) {
  const pin = macosRetirementAgents[agent];
  const archive = approvedRegularArtifact(sourcePath, pin.source, fail);
  const vendor = agent === 'codex' ? approvedRegularArtifact(vendorPath, pin.vendor, fail) : undefined;
  const patch = patchPath(agent);
  if (sha256File(patch) !== pin.patchSha256) fail(`${agent} patch differs from its delivery pin`);
  const output = newDirectory(outputPath);
  const source = newDirectory(join(output, 'source'));
  const home = newDirectory(join(output, 'home'));
  const env = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    COPYFILE_DISABLE: '1',
    npm_config_cache: join(output, 'npm-cache'),
    npm_config_update_notifier: 'false',
  };
  const settings = { cwd: source, env };
  run('/usr/bin/tar', ['-xzf', archive, '-C', source, '--strip-components=1'], settings);
  run('/usr/bin/git', ['apply', '--check', patch], settings);
  run('/usr/bin/git', ['apply', patch], settings);
  const artifact = join(output, pin.artifactName);
  const evidence = agent === 'codex' ? buildCodex(source, vendor, output, artifact, pin, env) : buildHermes(source, output, artifact, pin, env);
  const receipt = { ...identity(agent), artifactName: pin.artifactName, artifactSha256: sha256File(artifact), ...evidence };
  writeFileSync(join(output, receiptName), `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' });
  console.log(JSON.stringify(receipt));
}

function install(agent, artifactDirectory, nativeAgentRoot) {
  const pin = macosRetirementAgents[agent];
  const receipt = readJson(join(artifactDirectory, receiptName));
  assertIdentity(receipt, agent);
  if (receipt.artifactName !== pin.artifactName || !/^[0-9a-f]{64}$/u.test(receipt.artifactSha256 ?? '')) fail('invalid build receipt');
  const archive = approvedRegularArtifact(join(artifactDirectory, pin.artifactName), { name: pin.artifactName, sha256: receipt.artifactSha256 }, fail);
  const prefix = newDirectory(join(nativeAgentRoot, agent));
  const home = newDirectory(join(prefix, 'verification-home'));
  const profile = newDirectory(join(home, agent));
  const settings = {
    cwd: prefix,
    env: {
      ...process.env,
      HOME: home,
      ...(agent === 'codex' ? { CODEX_HOME: profile } : { HERMES_HOME: profile }),
      npm_config_cache: join(home, 'npm-cache'),
      npm_config_offline: 'true',
      npm_config_update_notifier: 'false',
      UV_OFFLINE: '1',
    },
  };
  let command = codexCommand;
  if (agent === 'codex') {
    run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', archive], settings);
  } else {
    const payload = newDirectory(join(prefix, 'payload'));
    run('/usr/bin/tar', ['-xzf', archive, '-C', payload], settings);
    command = `payload/${readJson(join(payload, 'manifest.json')).runtime.commands.hermes}`;
  }
  const executable = containedFile(prefix, command);
  const executableSha256 = sha256File(executable);
  if (agent === 'codex' && executableSha256 !== receipt.executableSha256) fail('Codex installed executable differs from the packaged binary');
  if (agent === 'hermes' && JSON.stringify(hermesRuntimeFiles(join(prefix, 'payload'))) !== JSON.stringify(receipt.runtimeFiles)) {
    fail('Hermes installed runtime files differ from the payload');
  }
  if (/\bv?(\d+\.\d+\.\d+)\b/u.exec(run(executable, ['--version'], { ...settings, capture: true }))?.[1] !== pin.version)
    fail(`${agent} installed version differs`);
  const [scope, action] = agent === 'codex' ? ['plugin', 'remove'] : ['plugins', 'disable'];
  const capture = { ...settings, capture: true };
  const commandHelp = run(executable, [scope, action, '--help'], capture);
  const resultHelp = run(executable, [scope, `${action}-result`, '--help'], capture);
  if (!commandHelp.includes('--expected-instance') || !commandHelp.includes('--operation-key') || !/operation[-_]key/iu.test(resultHelp)) {
    fail(`${agent} native retirement contract is absent`);
  }
  const bin = newDirectory(join(prefix, 'bin'));
  symlinkSync(relative(bin, executable), join(bin, agent));
  const installed = { ...receipt, command, executableSha256 };
  writeFileSync(join(prefix, receiptName), `${JSON.stringify(installed, null, 2)}\n`, { flag: 'wx' });
  console.log(JSON.stringify(installed));
}

export function verifyMacosRetirementInstallation(nativeAgentRoot, agent) {
  const prefix = join(nativeAgentRoot, agent);
  const data = readJson(join(prefix, receiptName));
  assertIdentity(data, agent);
  if (data.artifactName !== macosRetirementAgents[agent].artifactName || !/^[0-9a-f]{64}$/u.test(data.artifactSha256 ?? ''))
    fail('invalid installation receipt');
  const executable = containedFile(prefix, data.command);
  if (containedFile(prefix, `bin/${agent}`) !== executable || sha256File(executable) !== data.executableSha256) fail(`${agent} installed executable differs`);
  if (agent === 'hermes' && JSON.stringify(hermesRuntimeFiles(join(prefix, 'payload'))) !== JSON.stringify(data.runtimeFiles))
    fail('Hermes installed runtime differs');
  return data.artifactSha256;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [mode, agent, first, second, vendor, ...extra] = process.argv.slice(2);
  if (process.platform !== 'darwin' || process.arch !== 'arm64') fail(`delivery requires ${target}`);
  if (
    !Object.hasOwn(macosRetirementAgents, agent) ||
    extra.length > 0 ||
    !first ||
    !second ||
    (mode === 'build' && (agent === 'codex') !== (vendor !== undefined)) ||
    (mode === 'install' && vendor !== undefined)
  ) {
    fail('usage: build <agent> <new-artifact-dir> <source-archive> [codex-vendor-archive] | install <agent> <artifact-dir> <native-agent-root>');
  }
  if (mode === 'build') build(agent, first, second, vendor);
  else if (mode === 'install') install(agent, first, second);
  else fail('unknown delivery mode');
}
