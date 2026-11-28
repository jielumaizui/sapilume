import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCoreRuntimeBundler, createGenerationPathsPlugin } from './core-runtime-bundler.mjs';
import { replaceGeneratedDirectory } from './publish-generated-directory.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const coreRoot = join(repoRoot, 'apps', 'core');
const finalRoot = join(coreRoot, 'dist', 'development-executable');
const stagingRoot = join(coreRoot, 'dist', `.development-executable-${randomUUID()}`);
const previousRoot = join(coreRoot, 'dist', `.development-executable-previous-${randomUUID()}`);
const requireFromCore = createRequire(join(coreRoot, 'package.json'));
const { build } = requireFromCore('esbuild');
const contractModule = await import(pathToFileURL(join(coreRoot, 'dist', 'composition', 'development-executable-contract.js')));
const canonicalModule = await import(pathToFileURL(join(coreRoot, 'dist', 'support', 'canonical-json.js')));
const allocationModule = await import(pathToFileURL(join(coreRoot, 'dist', 'composition', 'stable-core-allocation-policy.js')));

const platform = process.platform;
const arch = process.arch;
if (!['darwin', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch) || (platform === 'win32' && arch !== 'x64')) {
  throw new Error(`DEVELOPMENT_EXECUTABLE_UNSUPPORTED: ${platform}/${arch}`);
}

const betterSqliteRoot = dirname(requireFromCore.resolve('better-sqlite3/package.json'));
const betterSqliteAddon = join(betterSqliteRoot, 'prebuilds', `${platform}-${arch}.node`);
const sqliteBuildProbe = new (requireFromCore('better-sqlite3'))(':memory:', { nativeBinding: betterSqliteAddon });
try {
  if (sqliteBuildProbe.prepare("SELECT sqlite_compileoption_used('DIRECT_OVERFLOW_READ') AS enabled").get().enabled !== 0) {
    throw new Error('SQLITE_BUILD_OPTIONS_MISMATCH: reinstall the patched better-sqlite3 with build scripts enabled');
  }
} finally {
  sqliteBuildProbe.close();
}
const sqliteVec = await import(pathToFileURL(requireFromCore.resolve('sqlite-vec')));
const sqliteVecAddon = sqliteVec.getLoadablePath();
const linkedomCanvasShim = join(dirname(requireFromCore.resolve('linkedom/package.json')), 'commonjs', 'canvas-shim.cjs');
const secureFilesAddon = join(repoRoot, 'packages', 'agent-connector-bridge', 'build', 'Release', 'secure_files.node');
const bundle = createCoreRuntimeBundler({ repoRoot, betterSqliteRoot, platform, defaultSecureFilesRoot: stagingRoot, build });
const generationPathsPlugin = createGenerationPathsPlugin(coreRoot);

function assertRegular(path, label) {
  const metadata = lstatSync(path, { bigint: true });
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`DEVELOPMENT_EXECUTABLE_SOURCE_INVALID: ${label}`);
  }
  return {
    dev: metadata.dev,
    ino: metadata.ino,
    size: metadata.size,
    mtimeNs: metadata.mtimeNs,
    sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
  };
}

function copyRegular(source, destination, executable = false) {
  const before = assertRegular(source, source);
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  copyFileSync(source, destination);
  chmodSync(destination, executable ? 0o700 : 0o600);
  const after = assertRegular(source, source);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.sha256 !== after.sha256 ||
    after.sha256 !== createHash('sha256').update(readFileSync(destination)).digest('hex')
  ) {
    throw new Error(`DEVELOPMENT_EXECUTABLE_SOURCE_CHANGED: ${source}`);
  }
}

function copyTree(sourceRoot, destinationRoot, allow) {
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const source = join(directory, entry.name);
      const relativePath = relative(sourceRoot, source).split(sep).join('/');
      if (entry.isSymbolicLink()) throw new Error(`DEVELOPMENT_EXECUTABLE_SOURCE_LINK: ${relativePath}`);
      if (entry.isDirectory()) {
        walk(source);
      } else if (entry.isFile() && allow(relativePath)) {
        copyRegular(source, join(destinationRoot, relativePath));
      } else if (!entry.isFile()) {
        throw new Error(`DEVELOPMENT_EXECUTABLE_SOURCE_TYPE: ${relativePath}`);
      }
    }
  };
  walk(sourceRoot);
}

const textOnlyCanvasPlugin = {
  name: 'sapilume-text-only-canvas',
  setup(buildApi) {
    buildApi.onResolve({ filter: /^canvas$/ }, () => ({ path: linkedomCanvasShim }));
  },
};

const executablePaths = contractModule.developmentExecutablePaths(platform);

function fileDescriptors(root) {
  const files = [];
  const seenExecutables = new Set();
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('DEVELOPMENT_EXECUTABLE_OUTPUT_LINK');
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) throw new Error('DEVELOPMENT_EXECUTABLE_OUTPUT_TYPE');
      const bytes = readFileSync(path);
      const relativePath = relative(root, path).split(sep).join('/');
      const executable = executablePaths.has(relativePath);
      if (executable) seenExecutables.add(relativePath);
      const actualMode = Number(lstatSync(path, { bigint: true }).mode & 0o777n);
      if (process.platform !== 'win32' && actualMode !== (executable ? 0o700 : 0o600)) {
        throw new Error(`DEVELOPMENT_EXECUTABLE_OUTPUT_MODE: ${relativePath}`);
      }
      files.push({
        path: relativePath,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        modeClass: executable ? 'EXECUTABLE_0755' : 'REGULAR_0644',
      });
    }
  };
  walk(root);
  if (seenExecutables.size !== executablePaths.size) throw new Error('DEVELOPMENT_EXECUTABLE_ENTRYPOINT_MISSING');
  return files;
}

try {
  mkdirSync(stagingRoot, { recursive: false, mode: 0o700 });
  await bundle(join(coreRoot, 'src', 'candidate-attestation-main.ts'), join(stagingRoot, 'candidate', 'main.mjs'), '../native', [], true);
  const migrationIds = readdirSync(join(repoRoot, 'db', 'global-migrations'))
    .map((name) => /^(\d{4})_[A-Za-z0-9_-]+\.sql$/u.exec(name)?.[1])
    .filter((id) => id !== undefined)
    .map(Number)
    .sort((left, right) => left - right);
  if (migrationIds.length === 0 || migrationIds.some((id, index) => id !== index + 1)) {
    throw new Error('DEVELOPMENT_EXECUTABLE_MIGRATION_SEQUENCE_INVALID');
  }
  const currentSchemaVersion = migrationIds.at(-1);
  const candidateMigrationPlan = {
    schema: 'SAPKG_MIGRATION_PLAN_V1',
    family: 'sapilume-global-v1',
    inputMin: currentSchemaVersion,
    inputMax: currentSchemaVersion,
    output: currentSchemaVersion,
    steps: [],
  };
  writeFileSync(join(stagingRoot, 'candidate', 'migration-plan.scj1'), canonicalModule.canonicalJsonScj1(candidateMigrationPlan), { mode: 0o600, flag: 'wx' });
  await bundle(join(coreRoot, 'src', 'main.ts'), join(stagingRoot, 'core', 'main.mjs'), '../native', [generationPathsPlugin], true);
  for (const name of ['quickjs-child-entry.blob', 'quickjs-child-entry.cjs', 'quickjs-child-entry.cjs.map', 'capability_exit.node'])
    copyRegular(join(coreRoot, 'dist', 'adapters', 'capability-runtime', name), join(stagingRoot, 'core', 'capability-runtime', name));
  await bundle(
    join(coreRoot, 'src', 'modules', 'context', 'worker', 'context-worker-entry.ts'),
    join(stagingRoot, 'core', 'worker', 'context-worker-entry.js'),
    '../../native',
  );
  if (platform === 'win32') {
    await bundle(join(coreRoot, 'src', 'adapters', 'sqlite', 'database-backup-entry.ts'), join(stagingRoot, 'core', 'database-backup-entry.js'), '../native');
  }
  if (platform === 'darwin') {
    copyRegular(join(coreRoot, 'dist', 'adapters', 'sqlite', 'database-checkpoint'), join(stagingRoot, 'core', 'database-checkpoint'), true);
  } else {
    await bundle(
      join(coreRoot, 'src', 'adapters', 'sqlite', 'database-checkpoint-entry.ts'),
      join(stagingRoot, 'core', 'database-checkpoint-entry.js'),
      '../native',
    );
  }
  await bundle(
    join(coreRoot, 'src', 'adapters', 'sqlite', 'database-integrity-entry.ts'),
    join(stagingRoot, 'core', 'database-integrity-entry.js'),
    '../native',
  );
  await bundle(join(coreRoot, 'src', 'support', 'diagnostic-sqlite-child.ts'), join(stagingRoot, 'core', 'diagnostic-sqlite-child.mjs'), '../native');
  if (platform === 'win32') {
    copyRegular(
      join(coreRoot, 'dist', 'modules', 'source-evidence', 'worker', 'office-worker-entry.js'),
      join(stagingRoot, 'core', 'worker', 'office-worker-entry.js'),
    );
    copyRegular(
      join(coreRoot, 'dist', 'modules', 'source-evidence', 'worker', 'office-worker-entry.js.map'),
      join(stagingRoot, 'core', 'worker', 'office-worker-entry.js.map'),
    );
  } else {
    await bundle(
      join(coreRoot, 'src', 'modules', 'source-evidence', 'worker', 'office-worker-entry.ts'),
      join(stagingRoot, 'core', 'worker', 'office-worker-entry.js'),
      '../../native',
      [textOnlyCanvasPlugin],
    );
  }
  const connectorEntries = [
    ['codex-connector', 'main.ts', 'main.js'],
    ['claude-code-connector', 'main.ts', 'main.js'],
    ['workbuddy-connector', 'main.ts', 'main.js'],
    ['opencode-connector', 'plugin.ts', 'plugin.js'],
    ['hermes-connector', 'main.ts', 'main.js'],
    ['cline-connector', 'plugin.ts', 'plugin.js'],
    ['openclaw-connector', 'plugin.ts', 'plugin.js'],
  ];
  const agentAssetsRoot = join(stagingRoot, 'agent-assets');
  for (const [application, source, output] of connectorEntries) {
    const connectorRoot = join(agentAssetsRoot, application);
    // OpenClaw captures its linked dependency as a package. The native binding
    // must be inside that package for the Gateway to capture and verify it.
    const capturePackage = application === 'openclaw-connector';
    const secureFilesRoot = capturePackage ? connectorRoot : agentAssetsRoot;
    await bundle(join(repoRoot, 'apps', application, 'src', source), join(connectorRoot, output), '../../native', [], false, secureFilesRoot);
    if (capturePackage) copyRegular(secureFilesAddon, join(connectorRoot, 'build', 'Release', 'secure_files.node'));
  }
  copyRegular(secureFilesAddon, join(stagingRoot, 'build', 'Release', 'secure_files.node'));
  if (platform === 'win32') {
    copyRegular(
      join(repoRoot, 'packages', 'agent-connector-bridge', 'build', 'Release', 'windows_office_sandbox_launcher.exe'),
      join(stagingRoot, 'build', 'Release', 'windows_office_sandbox_launcher.exe'),
      true,
    );
  }
  copyRegular(secureFilesAddon, join(stagingRoot, 'agent-assets', 'build', 'Release', 'secure_files.node'));
  copyRegular(betterSqliteAddon, join(stagingRoot, 'native', 'better_sqlite3.node'));
  copyRegular(sqliteVecAddon, join(stagingRoot, 'native', `vec0${platform === 'win32' ? '.dll' : '.dylib'}`));
  copyTree(join(repoRoot, 'db', 'global-migrations'), join(stagingRoot, 'db', 'global-migrations'), (path) => /^\d{4}_[A-Za-z0-9_-]+\.sql$/u.test(path));
  copyRegular(join(repoRoot, 'scripts', 'p2-restore-schema-classification.v1.json'), join(stagingRoot, 'db', 'p2-restore-schema-classification.v1.json'));
  copyTree(join(repoRoot, 'apps', 'control-center', 'dist'), join(stagingRoot, 'control-center'), (path) => !path.startsWith('.vite/'));
  copyTree(join(repoRoot, 'integrations', 'codex-marketplace'), join(stagingRoot, 'agent-assets', 'codex-marketplace'), () => true);
  writeFileSync(join(stagingRoot, 'package.json'), '{"version":"0.0.0","type":"module"}\n', { mode: 0o600, flag: 'wx' });
  if (platform === 'darwin') {
    writeFileSync(join(stagingRoot, allocationModule.CORE_ALLOCATION_POLICY_PATH), allocationModule.CORE_ALLOCATION_POLICY_BYTES, { mode: 0o600, flag: 'wx' });
  }
  copyRegular(join(coreRoot, 'dist', 'stable-launcher.cjs'), join(stagingRoot, 'core', 'stable-launcher.cjs'));

  const contract = contractModule.developmentExecutableContract({
    platform,
    arch,
    files: fileDescriptors(stagingRoot),
  });
  const receipt = {
    schema: 'SAPILUME_DEVELOPMENT_EXECUTABLE_BUILD_RECEIPT_V1',
    buildIdentity: contract.buildIdentity,
    executableInventoryDigest: contract.executableInventoryDigest,
    files: contract.inventory.files.length,
  };
  replaceGeneratedDirectory(stagingRoot, finalRoot, previousRoot);
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
} finally {
  rmSync(stagingRoot, { recursive: true, force: true });
}
