import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

function invalid(message) {
  throw new Error(`P2_WINDOWS_AGENT_PATCH_INVALID: ${message}`);
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function safePath(path) {
  return typeof path === 'string' && /^[A-Za-z0-9@_+./-]+$/u.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Review the declared package lifecycle, independently of the source patch. */
export function validatePackageLifecycle(patch) {
  const review = patch.installation;
  if (review === undefined) return;
  if (patch.consumer.length !== 1 || !Array.isArray(review.removedFiles) || !Array.isArray(review.binShims))
    invalid('package lifecycle is not a root Agent review');
  if (new Set(review.removedFiles).size !== review.removedFiles.length || new Set(review.binShims.map((bin) => bin.name)).size !== review.binShims.length)
    invalid('duplicate package lifecycle entry');
  for (const path of review.removedFiles) {
    if (!safePath(path) || !patch.packageFiles.some((file) => file.path === path) || patch.modifiedFiles.some((file) => file.path === path))
      invalid('lifecycle removal is not an unchanged original file');
  }
  for (const bin of review.binShims) {
    if (
      !/^[A-Za-z0-9_-]+$/u.test(bin.name) ||
      !safePath(bin.target) ||
      typeof bin.package !== 'string' ||
      typeof bin.version !== 'string' ||
      !Number.isSafeInteger(bin.bytes) ||
      bin.bytes < 0 ||
      !/^[a-f0-9]{64}$/u.test(bin.sha256)
    )
      invalid('reviewed package binary is malformed');
  }
  for (const key of ['posix', 'cmd', 'pwsh']) if (!/^[a-f0-9]{64}$/u.test(review.shimTemplates?.[key])) invalid('locked pnpm shim template is missing');
}

/** Verify pnpm-generated shims byte-for-byte, after substituting only their bound target. */
export function verifyPackageLifecycle(patch, current, resolveDependency, platform = process.platform) {
  const review = patch.installation;
  if (review === undefined) return { removed: [], generated: [] };
  validatePackageLifecycle(patch);
  const generated = [];
  const binDirectory = join(current.root, 'node_modules', '.bin');
  for (const bin of review.binShims) {
    if (bin.package !== current.manifest.name && current.manifest.dependencies?.[bin.package] === undefined)
      invalid('generated binary dependency edge is absent');
    const owner = bin.package === current.manifest.name ? current : resolveDependency(bin.package);
    if (owner.manifest.version !== bin.version) invalid('generated binary owner version differs');
    const declaredBins = typeof owner.manifest.bin === 'string' ? { [owner.manifest.name.split('/').at(-1)]: owner.manifest.bin } : owner.manifest.bin;
    if (typeof declaredBins?.[bin.name] !== 'string' || join(owner.root, declaredBins[bin.name]) !== join(owner.root, bin.target))
      invalid('generated binary target differs from its owner');
    const target = join(owner.root, bin.target);
    if (!lstatSync(target).isFile() || lstatSync(target).isSymbolicLink() || realpathSync.native(target) !== target)
      invalid('generated binary target is not direct');
    const bytes = readFileSync(target);
    if (bytes.length !== bin.bytes || digest(bytes) !== bin.sha256) invalid('generated binary target bytes differ');
    const targetRelative = relative(binDirectory, target);
    if (isAbsolute(targetRelative)) invalid('generated binary target is on another volume');
    const variants =
      platform === 'win32'
        ? [
            ['', 'posix'],
            ['.cmd', 'cmd'],
            ['.ps1', 'pwsh'],
          ]
        : [['', 'posix']];
    for (const [extension, template] of variants) {
      const path = `node_modules/.bin/${bin.name}${extension}`;
      const file = join(current.root, path);
      if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink() || realpathSync.native(file) !== file) invalid('generated shim is not direct');
      const targetText = targetRelative.split(sep).join(template === 'cmd' ? '\\' : '/');
      const normalized = readFileSync(file, 'utf8').replaceAll(targetText, '<TARGET>');
      if (digest(normalized) !== review.shimTemplates[template]) invalid('generated shim differs from the locked pnpm template');
      generated.push(path);
    }
  }
  return { removed: review.removedFiles, generated };
}
