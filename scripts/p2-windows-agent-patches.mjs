import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative, sep } from 'node:path';
import { validatePackageLifecycle, verifyPackageLifecycle } from './p2-windows-agent-package-lifecycle.mjs';

function invalid(message) {
  throw new Error(`P2_WINDOWS_AGENT_PATCH_INVALID: ${message}`);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function safeRelative(path) {
  if (typeof path !== 'string' || !/^[A-Za-z0-9@_+./-]+$/u.test(path) || path.split('/').some((part) => ['', '.', '..'].includes(part))) {
    invalid('patch path is not a safe relative path');
  }
  return path;
}

function directPath(root, path) {
  let current = root;
  const parts = safeRelative(path).split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) {
      invalid('patch path contains a link or non-regular entry');
    }
  }
  return current;
}

function regularTree(root, prefix = '') {
  const entries = [];
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    const relativePath = `${prefix}${name}`;
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) invalid('package or patch tree contains a symbolic link');
    if (stat.isDirectory()) entries.push(...regularTree(path, `${relativePath}/`));
    else if (stat.isFile()) {
      const bytes = readFileSync(path);
      entries.push({ path: relativePath, bytes: bytes.length, sha256: sha256(bytes) });
    } else invalid('package or patch tree contains a non-regular entry');
  }
  return entries;
}

function assertPatchDirectory(root, paths) {
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) invalid('project root is not a direct directory');
  const directory = join(root, 'patches');
  if (!existsSync(directory)) {
    if (paths.length !== 0) invalid('patch directory is missing');
    return;
  }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) invalid('patch directory is not direct');
  const actual = regularTree(directory)
    .map(({ path }) => `patches/${path}`)
    .sort();
  if (JSON.stringify(actual) !== JSON.stringify([...paths].sort())) invalid('extra or missing patch file');
}

function escaped(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function hasBoundPatch(value, base, digest) {
  const prefix = `${base}(patch_hash=${digest})`;
  if (!value.startsWith(prefix)) return false;
  const peers = value.slice(prefix.length);
  let depth = 0;
  for (const character of peers) {
    if (character === '(') depth += 1;
    else if (character === ')') {
      if (--depth < 0) return false;
    } else if (depth === 0) return false;
  }
  return depth === 0 && !peers.includes('patch_hash=');
}

/** Bind pnpm's execution map to the reviewed bytes and its generated lock references. */
export function readAgentPatches(root, manifest, lockfileBytes, packages) {
  const map = manifest.pnpm?.patchedDependencies ?? {};
  const reviews = manifest.sapilumeDependencyPatches ?? [];
  if (map === null || typeof map !== 'object' || Array.isArray(map) || !Array.isArray(reviews)) invalid('patch declarations are malformed');
  const selectors = Object.keys(map).sort();
  if (JSON.stringify(selectors) !== JSON.stringify(reviews.map(({ selector }) => selector).sort())) invalid('patch map and review set differ');
  if (selectors.length > 0 && manifest.pnpm.allowUnusedPatches !== false) invalid('unused patches must fail installation');
  assertPatchDirectory(root, Object.values(map));
  const lock = lockfileBytes.toString('utf8');
  const section = lock.match(/^patchedDependencies:\n([\s\S]*?)(?=^\S|$(?![\s\S]))/mu)?.[1] ?? '';
  const declared = [...section.matchAll(/^  (?:'([^']+)'|([^\s:]+)):\n    hash: ([a-f0-9]{64})\n    path: ([^\n]+)\n/gmu)];
  if (declared.map((entry) => entry[0]).join('') !== section.trimEnd() + (section ? '\n' : '')) invalid('lock patch declaration is malformed');
  if (JSON.stringify(declared.map((entry) => entry[1] ?? entry[2]).sort()) !== JSON.stringify(selectors)) invalid('lock patch set differs');
  const patchFiles = [];
  const patches = reviews.map((review) => {
    const { selector, path, baseIntegrity, modifiedFiles, packageFiles, consumer, entrypoint } = review;
    const original = packages.find((pkg) => `${pkg.name}@${pkg.version}` === selector);
    if (original === undefined) invalid('patch selector is not an exact locked package');
    if (map[selector] !== path || !path.startsWith('patches/')) invalid('patch path differs from its execution map');
    const bytes = readFileSync(directPath(root, path));
    if (bytes.includes(13)) invalid('CRLF patch is forbidden');
    const digest = sha256(bytes);
    const binding = declared.find((entry) => (entry[1] ?? entry[2]) === selector);
    if (review.sha256 !== digest || binding?.[3] !== digest || binding?.[4] !== path) invalid('patch bytes or lock hash/path differ');
    if (original.integrity !== baseIntegrity) invalid('base official package integrity differs');
    const text = bytes.toString('utf8');
    const changes = [...text.matchAll(/^--- a\/([^\n]+)\n\+\+\+ b\/([^\n]+)\n/gmu)];
    if (!Array.isArray(modifiedFiles) || modifiedFiles.length === 0 || changes.length !== modifiedFiles.length) invalid('patch changed-file set differs');
    const expectedPaths = modifiedFiles.map((file) => safeRelative(file.path)).sort();
    if (changes.some((match) => match[1] !== match[2]) || JSON.stringify(changes.map((match) => match[1]).sort()) !== JSON.stringify(expectedPaths)) {
      invalid('patch changes an undeclared path');
    }
    if (!Array.isArray(packageFiles) || packageFiles.length === 0 || new Set(packageFiles.map((file) => file.path)).size !== packageFiles.length) {
      invalid('original package file inventory is malformed');
    }
    for (const file of packageFiles) {
      safeRelative(file.path);
      if (!/^[a-f0-9]{64}$/u.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0) invalid('original package file identity is malformed');
    }
    safeRelative(entrypoint);
    if (!packageFiles.some((file) => file.path === entrypoint)) invalid('reviewed entrypoint is absent from package');
    for (const file of modifiedFiles) {
      const before = packageFiles.find((entry) => entry.path === file.path);
      if (before?.sha256 !== file.beforeSha256 || !/^[a-f0-9]{64}$/u.test(file.afterSha256) || !Number.isSafeInteger(file.afterBytes) || file.afterBytes < 0) {
        invalid('reviewed package postimage is malformed');
      }
    }
    if (!Array.isArray(consumer) || consumer.length < 1 || consumer[0] !== Object.keys(manifest.dependencies)[0] || consumer.at(-1) !== original.name) {
      invalid('patch consumer does not bind the Agent and library');
    }
    for (const name of consumer) if (!packages.some((pkg) => pkg.name === name)) invalid('patch consumer is absent from graph');
    const snapshots = lock.slice(lock.indexOf('\nsnapshots:\n'));
    const heads = [...snapshots.matchAll(/^  (?:'([^']+)'|([^\n]+)):(?: \{\})?$/gmu)].map((match) => match[1] ?? match[2]);
    const selectedHeads = heads.filter((head) => head === selector || head.startsWith(`${selector}(`));
    if (selectedHeads.length === 0 || selectedHeads.some((head) => !hasBoundPatch(head, selector, digest))) {
      invalid('snapshot patch hash is missing or inconsistent');
    }
    const references = [...snapshots.matchAll(new RegExp(`^      (?:'${escaped(original.name)}'|${escaped(original.name)}): ([^\\n]+)$`, 'gmu'))]
      .map((match) => match[1])
      .filter((value) => value === original.version || value.startsWith(`${original.version}(`));
    if (consumer.length === 1) {
      const importers = lock.slice(lock.indexOf('\nimporters:\n'), lock.indexOf('\npackages:\n'));
      const rootReference = importers.match(
        new RegExp(`^      (?:'${escaped(original.name)}'|${escaped(original.name)}):\\n        specifier: [^\\n]+\\n        version: ([^\\n]+)$`, 'mu'),
      )?.[1];
      if (rootReference === undefined) invalid('root consumer patch hash is missing');
      references.push(rootReference);
    }
    if (references.length === 0 || references.some((value) => !hasBoundPatch(value, original.version, digest))) {
      invalid('consumer patch hash is missing or inconsistent');
    }
    validatePackageLifecycle(review);
    patchFiles.push({ relativePath: path, bytes });
    return { ...review, bytes: bytes.length, pnpmNormalizedSha256: digest };
  });
  const allowedHashes = new Set(patches.map((patch) => patch.sha256));
  for (const match of lock.matchAll(/patch_hash=([^)]*)/gu)) if (!allowedHashes.has(match[1])) invalid('undeclared lock patch hash');
  return { patches, patchFiles };
}

export function copyAgentPatchFiles(contract, project) {
  assertPatchDirectory(project, []);
  for (const { relativePath, bytes } of contract.patchFiles) {
    const parts = safeRelative(relativePath).split('/');
    let parent = project;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 });
      const stat = lstatSync(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink()) invalid('patch destination is not direct');
    }
    writeFileSync(join(project, relativePath), bytes, { flag: 'wx', mode: 0o600 });
  }
}

export function verifyAgentPatchFiles(contract, project) {
  assertPatchDirectory(
    project,
    contract.patchFiles.map(({ relativePath }) => relativePath),
  );
  for (const { relativePath, bytes } of contract.patchFiles) {
    if (!readFileSync(directPath(project, relativePath)).equals(bytes)) invalid('staged patch bytes differ');
  }
}

function contained(root, path) {
  const rel = relative(root, path);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) invalid('installed consumer escaped the isolated project');
  return path;
}

/** Resolve each dependency in its actual parent's Node search paths, without loading Agent code. */
function resolvePackage(project, from, name) {
  const search = createRequire(join(from, 'package.json')).resolve.paths(name);
  for (const directory of search ?? []) {
    const entry = join(directory, name);
    if (!existsSync(entry)) continue;
    const root = contained(project, realpathSync.native(entry));
    const manifest = JSON.parse(readFileSync(directPath(root, 'package.json'), 'utf8'));
    if (manifest.name !== name) invalid('installed consumer package identity differs');
    return { root, manifest };
  }
  invalid('installed consumer dependency is missing');
}

export function verifyInstalledAgentPatches(contract, projectPath) {
  const metadata = lstatSync(projectPath);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) invalid('project root is not a direct directory');
  const project = realpathSync.native(projectPath);
  for (const patch of contract.inventory.patches) {
    let current = { root: project, manifest: JSON.parse(contract.manifestBytes.toString('utf8')) };
    let parent = project;
    for (const name of patch.consumer) {
      if (current.manifest.dependencies?.[name] === undefined) invalid('installed consumer dependency edge is absent');
      parent = current.root;
      current = resolvePackage(project, current.root, name);
    }
    if (`${current.manifest.name}@${current.manifest.version}` !== patch.selector) invalid('installed patched package version differs');
    const lifecycle = verifyPackageLifecycle(patch, current, (name) => resolvePackage(project, current.root, name));
    const expected = patch.packageFiles
      .filter((file) => !lifecycle.removed.includes(file.path))
      .map((file) => {
        const change = patch.modifiedFiles.find((entry) => entry.path === file.path);
        return change === undefined ? file : { path: file.path, bytes: change.afterBytes, sha256: change.afterSha256 };
      });
    const order = (a, b) => a.path.localeCompare(b.path, 'en-US');
    if (
      JSON.stringify(
        regularTree(current.root)
          .filter((file) => !lifecycle.generated.includes(file.path))
          .sort(order),
      ) !== JSON.stringify(expected.sort(order))
    )
      invalid('installed patched package postimage differs');
    const entry = contained(current.root, createRequire(join(parent, 'package.json')).resolve(current.manifest.name));
    if (entry !== join(current.root, safeRelative(patch.entrypoint))) invalid('installed reviewed library entry differs');
  }
}
