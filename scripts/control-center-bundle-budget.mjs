import { readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KIB = 1024;

export const CONTROL_CENTER_BUNDLE_BUDGET = Object.freeze({
  entryRawBytes: 450 * KIB,
  entryGzipBytes: 140 * KIB,
  initialRawBytes: 450 * KIB,
  initialGzipBytes: 140 * KIB,
});

function assetBytes(distDir, file) {
  const path = join(distDir, file);
  return {
    raw: statSync(path).size,
    gzip: gzipSync(readFileSync(path)).byteLength,
  };
}

function modulePreloads(html) {
  return [...html.matchAll(/<link\b[^>]*>/gi)]
    .map(([tag]) => {
      if (!/\brel=["']modulepreload["']/i.test(tag)) return null;
      const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1];
      if (href === undefined || /^(?:[a-z]+:)?\/\//i.test(href)) {
        throw new Error(`invalid Control Center modulepreload: ${href ?? tag}`);
      }
      return new URL(href, 'https://sapilume.invalid/').pathname.replace(/^\//, '');
    })
    .filter((file) => file !== null);
}

export function inspectControlCenterBundle(distDir) {
  const manifest = JSON.parse(readFileSync(join(distDir, '.vite', 'manifest.json'), 'utf8'));
  const entries = Object.entries(manifest).filter(([, record]) => record.isEntry === true);
  if (entries.length !== 1) {
    throw new Error(`expected one Control Center entry, found ${entries.length}`);
  }
  const [entryKey, entry] = entries[0];
  const recordsByFile = new Map(
    Object.entries(manifest).map(([key, record]) => [record.file, { key, record }]),
  );
  const initialKeys = new Set();
  const visit = (key) => {
    if (initialKeys.has(key)) return;
    const record = manifest[key];
    if (record === undefined) throw new Error(`manifest import is missing: ${key}`);
    initialKeys.add(key);
    for (const dependency of record.imports ?? []) visit(dependency);
  };
  visit(entryKey);

  const preloadFiles = modulePreloads(readFileSync(join(distDir, 'index.html'), 'utf8'));
  const initialAssets = new Map(
    [...initialKeys]
      .map((key) => ({ key, record: manifest[key] }))
      .filter(({ record }) => /\.m?js$/.test(record.file))
      .map(({ key, record }) => [record.file, { key, file: record.file }]),
  );
  for (const file of preloadFiles.filter((candidate) => /\.m?js$/.test(candidate))) {
    const known = recordsByFile.get(file);
    initialAssets.set(file, { key: known?.key ?? `<modulepreload:${file}>`, file });
  }
  const initialJavaScript = [...initialAssets.values()].map((asset) => ({
    ...asset,
    ...assetBytes(distDir, asset.file),
  }));
  const entryBytes = assetBytes(distDir, entry.file);
  const staticallyLoadedDynamicEntries = new Set(
    [...initialKeys].filter((key) => key !== entryKey && manifest[key]?.isDynamicEntry === true),
  );
  for (const file of preloadFiles) {
    const known = recordsByFile.get(file);
    if (known?.record.isDynamicEntry === true) staticallyLoadedDynamicEntries.add(known.key);
  }
  return {
    entry: { key: entryKey, file: entry.file, ...entryBytes },
    initialJavaScript,
    initialRawBytes: initialJavaScript.reduce((total, asset) => total + asset.raw, 0),
    initialGzipBytes: initialJavaScript.reduce((total, asset) => total + asset.gzip, 0),
    modulePreloadFiles: preloadFiles,
    staticallyLoadedDynamicEntries: [...staticallyLoadedDynamicEntries],
  };
}

export function assertControlCenterBundle(report, budget = CONTROL_CENTER_BUNDLE_BUDGET) {
  const failures = [];
  const bounded = (label, actual, maximum) => {
    if (actual > maximum) failures.push(`${label}: ${actual} > ${maximum} bytes`);
  };
  bounded('entry raw', report.entry.raw, budget.entryRawBytes);
  bounded('entry gzip', report.entry.gzip, budget.entryGzipBytes);
  bounded('initial graph raw', report.initialRawBytes, budget.initialRawBytes);
  bounded('initial graph gzip', report.initialGzipBytes, budget.initialGzipBytes);
  if (report.staticallyLoadedDynamicEntries.length > 0) {
    failures.push(
      `dynamic entries became startup dependencies: ${report.staticallyLoadedDynamicEntries.join(', ')}`,
    );
  }
  if (failures.length > 0) throw new Error(`Control Center bundle budget failed\n${failures.join('\n')}`);
}

export function checkControlCenterBundle(distDir) {
  const report = inspectControlCenterBundle(distDir);
  assertControlCenterBundle(report);
  console.info(JSON.stringify({ controlCenterBundle: report }));
  return report;
}

const invokedPath = process.argv[1] === undefined ? null : pathToFileURL(resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  checkControlCenterBundle(join(repositoryRoot, 'apps', 'control-center', 'dist'));
}
