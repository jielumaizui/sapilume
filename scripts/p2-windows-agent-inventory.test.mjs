import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createWindowsAgentCellDescriptor } from './p2-windows-agent-installation-evidence.mjs';
import { readAgentLockInventory, readAgentLockProjectInventory } from './p2-windows-agent-inventory.mjs';
import { verifyPackageLifecycle } from './p2-windows-agent-package-lifecycle.mjs';
import { copyAgentPatchFiles, verifyAgentPatchFiles, verifyInstalledAgentPatches } from './p2-windows-agent-patches.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function rejectedRunner(project, root, phase = 'fetch') {
  const contract = readAgentLockInventory('cline');
  const result = spawnSync(
    process.execPath,
    [
      join(repo, 'scripts/run-locked-pnpm.mjs'),
      '--verified-agent-lock',
      'cline',
      contract.digest,
      phase,
      phase,
      '--prod',
      '--frozen-lockfile',
      '--ignore-workspace',
      '--dir',
      project,
      '--store-dir',
      join(root, 'sapilume-agent-cli/pnpm-store'),
      ...(phase === 'install' ? ['--offline'] : []),
    ],
    {
      cwd: repo,
      env: { ...process.env, RUNNER_TEMP: root },
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(join(root, 'sapilume-agent-cli/pnpm-store')), false);
  assert.equal(existsSync(join(root, 'sapilume-agent-cli/agent-cell.json')), false);
  return result;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-agent-patch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'sapilume-agent-cli', 'npm-agent-project');
  cpSync(join(repo, 'scripts/p2-windows-agent-locks/cline'), project, { recursive: true });
  return { root, project, patch: join(project, 'patches/node-forge@1.4.4.patch') };
}

function manifest(project, modify) {
  const path = join(project, 'package.json');
  const value = JSON.parse(readFileSync(path, 'utf8'));
  modify(value);
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function lock(project, modify) {
  const path = join(project, 'pnpm-lock.yaml');
  writeFileSync(path, modify(readFileSync(path, 'utf8')));
}

for (const suite of ['cline', 'codex', 'openclaw', 'opencode']) {
  test(`V2 ${suite} binds the exact graph and reviewed patch set`, () => {
    const contract = readAgentLockInventory(suite);
    assert.equal(contract.inventory.schema, 'P2_WINDOWS_NPM_AGENT_INVENTORY_V2');
    assert.equal(contract.inventory.patches.length, suite === 'cline' ? 6 : suite === 'openclaw' ? 1 : 0);
    if (suite !== 'cline') return;
    assert.deepEqual(
      contract.inventory.patches.map((patch) => patch.selector),
      [
        'node-forge@1.4.4',
        'hono@4.13.21',
        'follow-redirects@1.16.3',
        '@ai-sdk/provider-utils@5.0.0',
        '@opentelemetry/core@2.6.1',
        '@simple-git/argv-parser@1.1.1',
      ],
    );
    const [patch] = contract.inventory.patches;
    assert.equal(patch.sha256, digest(contract.patchFiles[0].bytes));
    assert.equal(patch.pnpmNormalizedSha256, patch.sha256);
    assert.equal(patch.baseIntegrity, contract.inventory.packages.find((pkg) => pkg.name === 'node-forge').integrity);
    assert.deepEqual(
      patch.modifiedFiles.map((file) => file.path),
      ['lib/pbe.js', 'lib/pem.js'],
    );
  });
}

test('Cline locks the Dify downloader edge to the fixed external transport and retires its old parser', () => {
  const contract = readAgentLockInventory('cline');
  const manifest = JSON.parse(contract.manifestBytes.toString('utf8'));
  assert.deepEqual(manifest.pnpm.overrides, { '@ai-sdk/provider-utils@3.0.37>undici': '6.28.1' });
  const provider = contract.lockfileBytes
    .toString('utf8')
    .split('\n\n')
    .find((entry) => entry.startsWith("  '@ai-sdk/provider-utils@3.0.37(zod@3.25.76)':\n"));
  assert.ok(provider?.split('\n').includes('      undici: 6.28.1'));
  assert.deepEqual(
    contract.inventory.packages.filter(({ name }) => name === 'undici').map(({ version }) => version),
    ['6.28.1', '7.29.1'],
  );
  assert.equal(
    contract.inventory.packages.some(({ name }) => name === '@fastify/busboy'),
    false,
  );
  assert.ok(contract.inventory.packages.some(({ name }) => name === '@cline/cli-windows-x64'));
});

const invalidCases = [
  [
    'symlink project root',
    ({ project, root }) => {
      const target = join(root, 'alternate-project');
      renameSync(project, target);
      symlinkSync(target, project, 'junction');
    },
    /project root is not a direct directory/u,
  ],
  ['missing patch', ({ patch }) => rmSync(patch), /ENOENT|extra or missing patch/u],
  ['changed patch bytes', ({ patch }) => writeFileSync(patch, `${readFileSync(patch)}\n`), /patch bytes or lock hash/u],
  ['CRLF patch', ({ patch }) => writeFileSync(patch, readFileSync(patch, 'utf8').replaceAll('\n', '\r\n')), /CRLF patch/u],
  [
    'absolute patch path',
    ({ project }) =>
      manifest(project, (m) => {
        m.pnpm.patchedDependencies['node-forge@1.4.4'] = '/outside.patch';
      }),
    /extra or missing patch|patch path/u,
  ],
  [
    'parent traversal path',
    ({ project }) =>
      manifest(project, (m) => {
        m.pnpm.patchedDependencies['node-forge@1.4.4'] = 'patches/../outside.patch';
      }),
    /extra or missing patch|patch path/u,
  ],
  [
    'symlink patch',
    ({ patch, root }) => {
      const target = join(root, 'payload');
      writeFileSync(target, readFileSync(patch));
      rmSync(patch);
      symlinkSync(target, patch);
    },
    /symbolic link/u,
  ],
  [
    'symlink patch parent',
    ({ project, root }) => {
      const source = join(project, 'patches');
      const target = join(root, 'payloads');
      cpSync(source, target, { recursive: true });
      rmSync(source, { recursive: true });
      symlinkSync(target, source, 'junction');
    },
    /patch directory is not direct/u,
  ],
  ['extra patch file', ({ project }) => writeFileSync(join(project, 'patches/extra.patch'), 'extra'), /extra or missing patch/u],
  [
    'range selector',
    ({ project }) =>
      manifest(project, (m) => {
        const old = 'node-forge@1.4.4';
        m.pnpm.patchedDependencies['node-forge@^1.4.4'] = m.pnpm.patchedDependencies[old];
        delete m.pnpm.patchedDependencies[old];
        m.sapilumeDependencyPatches[0].selector = 'node-forge@^1.4.4';
      }),
    /lock patch set differs|exact locked package/u,
  ],
  [
    'unapplied declaration',
    ({ project }) =>
      manifest(project, (m) => {
        m.pnpm.allowUnusedPatches = true;
      }),
    /unused patches/u,
  ],
  [
    'selector absent from graph',
    ({ project }) => lock(project, (s) => s.replace('  node-forge@1.4.4:\n    resolution:', '  node-forge@1.4.3:\n    resolution:')),
    /exact locked package/u,
  ],
  [
    'lock path mismatch',
    ({ project }) => lock(project, (s) => s.replace('path: patches/node-forge@1.4.4.patch', 'path: patches/other.patch')),
    /lock hash\/path differ/u,
  ],
  ['lock hash mismatch', ({ project }) => lock(project, (s) => s.replace(/hash: [a-f0-9]{64}/u, `hash: ${'0'.repeat(64)}`)), /lock hash\/path differ/u],
  [
    'snapshot hash mismatch',
    ({ project }) => lock(project, (s) => s.replace(/node-forge@1.4.4\(patch_hash=[a-f0-9]{64}\)/u, `node-forge@1.4.4(patch_hash=${'0'.repeat(64)})`)),
    /snapshot patch hash/u,
  ],
  [
    'consumer hash missing',
    ({ project }) => lock(project, (s) => s.replace(/node-forge: 1.4.4\(patch_hash=[a-f0-9]{64}\)/u, 'node-forge: 1.4.4')),
    /consumer patch hash/u,
  ],
  [
    'base SHA512 mismatch',
    ({ project }) => lock(project, (s) => s.replace(/(node-forge@1.4.4:\n    resolution: \{integrity: )sha512-[^}]+/u, '$1sha512-AAAA')),
    /base official package integrity/u,
  ],
];

for (const [name, mutate, expected] of invalidCases) {
  test(`rejects ${name} while reading the inventory before an installation can start`, (t) => {
    const f = fixture(t);
    mutate(f);
    assert.throws(() => readAgentLockProjectInventory('cline', f.project), expected);
    const result = rejectedRunner(f.project, f.root);
    assert.match(result.stderr, /P2_WINDOWS_AGENT_PATCH_INVALID:|Agent lock project differs from its committed inventory/u);
  });
}

test('copies exact patch bytes and rejects fetch-to-install tampering at the real runner boundary', (t) => {
  const f = fixture(t);
  const contract = readAgentLockInventory('cline');
  rmSync(join(f.project, 'patches'), { recursive: true });
  copyAgentPatchFiles(contract, f.project);
  verifyAgentPatchFiles(contract, f.project);
  writeFileSync(f.patch, `${readFileSync(f.patch)}\n`);
  for (const phase of ['fetch', 'install']) {
    const result = rejectedRunner(f.project, f.root, phase);
    assert.match(result.stderr, /P2_WINDOWS_AGENT_PATCH_INVALID: staged patch bytes differ/u);
  }
});

test('rejects a symlinked patch destination before copying any payload', (t) => {
  const f = fixture(t);
  const target = join(f.root, 'copy-target');
  const alias = join(f.root, 'copy-alias');
  mkdirSync(target);
  symlinkSync(target, alias, 'junction');
  assert.throws(() => copyAgentPatchFiles(readAgentLockInventory('cline'), alias), /project root is not a direct directory/u);
  assert.equal(existsSync(join(target, 'patches')), false);
});

function installedFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-agent-postimage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = join(root, 'node_modules/agent/node_modules/jks/node_modules/forge');
  mkdirSync(join(library, 'lib'), { recursive: true });
  const manifestBytes = Buffer.from(JSON.stringify({ dependencies: { agent: '1.0.0' } }));
  writeFileSync(join(root, 'package.json'), manifestBytes);
  writeFileSync(join(root, 'node_modules/agent/package.json'), JSON.stringify({ name: 'agent', version: '1.0.0', dependencies: { jks: '1.0.0' } }));
  writeFileSync(
    join(root, 'node_modules/agent/node_modules/jks/package.json'),
    JSON.stringify({ name: 'jks', version: '1.0.0', dependencies: { forge: '1.0.0' } }),
  );
  const files = {
    'package.json': JSON.stringify({ name: 'forge', version: '1.0.0', main: 'lib/index.js' }),
    'lib/index.js': 'module.exports = 1;\n',
    'lib/untouched.js': '// unchanged\n',
  };
  for (const [path, bytes] of Object.entries(files)) writeFileSync(join(library, path), bytes);
  const contract = {
    manifestBytes,
    inventory: {
      patches: [
        {
          selector: 'forge@1.0.0',
          entrypoint: 'lib/index.js',
          consumer: ['agent', 'jks', 'forge'],
          packageFiles: Object.entries(files).map(([path, bytes]) => ({ path, bytes: Buffer.byteLength(bytes), sha256: digest(bytes) })),
          modifiedFiles: [{ path: 'lib/index.js', afterBytes: Buffer.byteLength(files['lib/index.js']), afterSha256: digest(files['lib/index.js']) }],
        },
      ],
    },
  };
  return { root, library, contract };
}

for (const [name, mutate] of [
  ['unpatched library', ({ library }) => writeFileSync(join(library, 'lib/index.js'), 'module.exports = 0;\n')],
  ['changed unpatched package file', ({ library }) => writeFileSync(join(library, 'lib/untouched.js'), '// altered\n')],
  ['extra package file', ({ library }) => writeFileSync(join(library, 'extra.js'), '// extra\n')],
  [
    'undeclared dependency edge',
    ({ root }) => writeFileSync(join(root, 'node_modules/agent/package.json'), JSON.stringify({ name: 'agent', dependencies: {} })),
  ],
]) {
  test(`rejects installed ${name} before the caller invokes a CLI or writes a cell`, (t) => {
    const f = installedFixture(t);
    mutate(f);
    assert.throws(
      () => verifyInstalledAgentPatches(f.contract, f.root),
      /P2_WINDOWS_AGENT_PATCH_INVALID: (installed patched package postimage differs|installed consumer dependency edge is absent)/u,
    );
    assert.equal(existsSync(join(f.root, 'agent-cell.json')), false);
  });
}

test('resolves the parent-local library despite a same-name root decoy and binds a cell to the installed tree', (t) => {
  const f = installedFixture(t);
  mkdirSync(join(f.root, 'node_modules/forge'));
  writeFileSync(join(f.root, 'node_modules/forge/package.json'), JSON.stringify({ name: 'forge', version: '0.0.0' }));
  verifyInstalledAgentPatches(f.contract, f.root);
  const bytes = Buffer.from('synthetic unit-test inventory\n');
  writeFileSync(join(f.root, 'agent-inventory.json'), bytes);
  const executable = join(f.root, 'synthetic.cmd');
  writeFileSync(executable, '@echo synthetic\n');
  const cell = createWindowsAgentCellDescriptor(f.root, executable, {
    suite: 'cline',
    executable: 'synthetic.cmd',
    sourceIdentity: 'synthetic',
    inventoryDigest: digest(bytes),
  });
  assert.equal(cell.state, 'INSTALLED');
  assert.equal(cell.sourceInventorySha256, digest(bytes));
  assert.ok(cell.installationInventory.fileCount >= 8);
});

test('rejects a symlinked installed project before checking its otherwise valid library', (t) => {
  const f = installedFixture(t);
  const alias = join(f.root, 'project-alias');
  symlinkSync(f.root, alias, 'junction');
  assert.throws(() => verifyInstalledAgentPatches(f.contract, alias), /project root is not a direct directory/u);
  assert.equal(existsSync(join(f.root, 'agent-cell.json')), false);
});

test('binds every patched peer snapshot while retaining independent unpatched versions', (t) => {
  const f = fixture(t);
  lock(f.project, (value) =>
    value
      .replaceAll(/(node-forge@1\.4\.4\(patch_hash=[a-f0-9]{64}\)):/gu, '$1(zod@4.6.4):')
      .replaceAll(/(node-forge: 1\.4\.4\(patch_hash=[a-f0-9]{64}\))/gu, '$1(zod@4.6.4)')
      .replace('snapshots:\n', 'snapshots:\n\n  independent-parent@1.0.0:\n    dependencies:\n      node-forge: 1.4.3\n'),
  );
  assert.equal(readAgentLockProjectInventory('cline', f.project).inventory.patches.length, 6);
});

test('rejects an unpatched peer instance even when another peer has the reviewed hash', (t) => {
  const f = fixture(t);
  lock(f.project, (value) => value.replace('snapshots:\n', 'snapshots:\n\n  node-forge@1.4.4(zod@4.6.4): {}\n'));
  assert.throws(() => readAgentLockProjectInventory('cline', f.project), /snapshot patch hash/u);
});

test('uses the reviewed real entrypoint rather than a Forge-specific entry name', (t) => {
  const f = installedFixture(t);
  const patch = f.contract.inventory.patches[0];
  const packageFile = patch.packageFiles.find((file) => file.path === 'package.json');
  const value = JSON.stringify({ name: 'forge', version: '1.0.0', main: 'lib/actual.js' });
  writeFileSync(join(f.library, 'package.json'), value);
  packageFile.bytes = Buffer.byteLength(value);
  packageFile.sha256 = digest(value);
  renameSync(join(f.library, 'lib/index.js'), join(f.library, 'lib/actual.js'));
  patch.packageFiles.find((file) => file.path === 'lib/index.js').path = 'lib/actual.js';
  patch.modifiedFiles[0].path = 'lib/actual.js';
  patch.entrypoint = 'lib/actual.js';
  verifyInstalledAgentPatches(f.contract, f.root);
});

function rootPatchFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-agent-root-patch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  cpSync(join(repo, 'scripts/p2-windows-agent-locks/openclaw'), project, { recursive: true });
  return project;
}

test('binds a root Agent patch to its official artifact, peer snapshot and importer', (t) => {
  const contract = readAgentLockProjectInventory('openclaw', rootPatchFixture(t));
  assert.equal(contract.inventory.patches.length, 1);
  assert.deepEqual(contract.inventory.patches[0].consumer, ['openclaw']);
  assert.equal(contract.inventory.patches[0].selector, 'openclaw@2026.11.8');
});

test('rejects an unpatched root importer even when the root snapshot is patched', (t) => {
  const project = rootPatchFixture(t);
  lock(project, (value) => value.replace(/(        version: 2026\.11\.8)\(patch_hash=[a-f0-9]{64}\)/u, '$1'));
  assert.throws(() => readAgentLockProjectInventory('openclaw', project), /consumer patch hash/u);
});

test('rejects an unpatched root snapshot even when the importer is patched', (t) => {
  const project = rootPatchFixture(t);
  lock(project, (value) => value.replace(/(  openclaw@2026\.11\.8)\(patch_hash=[a-f0-9]{64}\)/u, '$1'));
  assert.throws(() => readAgentLockProjectInventory('openclaw', project), /snapshot patch hash/u);
});

function lifecycleFixture(t, platform = process.platform) {
  const f = installedFixture(t);
  const newRoot = join(f.root, 'node_modules/forge');
  renameSync(f.library, newRoot);
  f.library = newRoot;
  f.contract.manifestBytes = Buffer.from(JSON.stringify({ dependencies: { forge: '1.0.0' } }));
  const patch = f.contract.inventory.patches[0];
  patch.consumer = ['forge'];
  const manifestText = JSON.stringify({ name: 'forge', version: '1.0.0', main: 'lib/index.js', bin: { forge: 'lib/index.js' } });
  writeFileSync(join(newRoot, 'package.json'), manifestText);
  Object.assign(
    patch.packageFiles.find((file) => file.path === 'package.json'),
    { bytes: Buffer.byteLength(manifestText), sha256: digest(manifestText) },
  );
  patch.packageFiles.push({ path: '.pending', bytes: 0, sha256: digest('') });
  const template = 'exec node "$basedir/<TARGET>" "$@"\n';
  patch.installation = {
    removedFiles: ['.pending'],
    binShims: [
      {
        name: 'forge',
        package: 'forge',
        version: '1.0.0',
        target: 'lib/index.js',
        bytes: patch.modifiedFiles[0].afterBytes,
        sha256: patch.modifiedFiles[0].afterSha256,
      },
    ],
    shimTemplates: { posix: digest(template), cmd: digest(template), pwsh: digest(template) },
  };
  mkdirSync(join(newRoot, 'node_modules/.bin'), { recursive: true });
  f.shim = join(newRoot, 'node_modules/.bin/forge');
  writeFileSync(f.shim, template.replace('<TARGET>', '../../lib/index.js'));
  if (platform === 'win32') {
    writeFileSync(`${f.shim}.cmd`, template.replace('<TARGET>', '..\\..\\lib\\index.js'));
    writeFileSync(`${f.shim}.ps1`, template.replace('<TARGET>', '../../lib/index.js'));
  }
  return f;
}

test('verifies reviewed lifecycle removal and exact generated shim without excluding other files', (t) => {
  const f = lifecycleFixture(t);
  verifyInstalledAgentPatches(f.contract, f.root);
});

for (const [name, mutate] of [
  ['added shim code', (f) => writeFileSync(f.shim, 'unexpected\n' + readFileSync(f.shim, 'utf8'))],
  ['changed shim target', (f) => writeFileSync(f.shim, readFileSync(f.shim, 'utf8').replace('lib/index.js', 'lib/untouched.js'))],
  ['extra shim', (f) => writeFileSync(join(f.library, 'node_modules/.bin/extra'), 'unexpected')],
  ['missing shim', (f) => rmSync(f.shim)],
  ['unsettled marker', (f) => writeFileSync(join(f.library, '.pending'), '')],
  [
    'changed binary owner',
    (f) => {
      const p = join(f.library, 'package.json');
      const m = JSON.parse(readFileSync(p));
      m.bin.forge = 'lib/untouched.js';
      writeFileSync(p, JSON.stringify(m));
    },
  ],
]) {
  test(`rejects installed lifecycle ${name}`, (t) => {
    const f = lifecycleFixture(t);
    mutate(f);
    assert.throws(() => verifyInstalledAgentPatches(f.contract, f.root), /P2_WINDOWS_AGENT_PATCH_INVALID|ENOENT/u);
  });
}

test('Windows shim contract requires exact cmd and PowerShell bytes as well as POSIX bytes', (t) => {
  const f = lifecycleFixture(t, 'win32');
  const root = realpathSync.native(f.library);
  const current = { root, manifest: JSON.parse(readFileSync(join(root, 'package.json'))) };
  const verify = () =>
    verifyPackageLifecycle(
      f.contract.inventory.patches[0],
      current,
      () => {
        throw new Error('unexpected dependency');
      },
      'win32',
    );
  assert.deepEqual(verify().generated, ['node_modules/.bin/forge', 'node_modules/.bin/forge.cmd', 'node_modules/.bin/forge.ps1']);
  writeFileSync(`${f.shim}.cmd`, readFileSync(`${f.shim}.cmd`, 'utf8') + 'unexpected command');
  assert.throws(verify, /locked pnpm template/u);
});
