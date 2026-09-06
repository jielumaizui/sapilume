import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repositoryRoot = resolve(import.meta.dirname, '..');
const coverageAreas = [
  'agent-connector-bridge',
  'claude-code-connector',
  'cline-connector',
  'codex-connector',
  'contracts',
  'control-center',
  'core',
  'hermes-connector',
  'openclaw-connector',
  'opencode-connector',
];

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function normalizeSourcePath(root, path) {
  const normalized = path.startsWith(root) ? relative(root, path) : path;
  return normalized.replaceAll('\\', '/');
}

export function checkCriticalCoverage({ root = repositoryRoot, areas = coverageAreas, ownership } = {}) {
  const failures = [];
  const ownerPath = join(root, 'scripts', 'critical-coverage-owners.v1.json');
  const owners = ownership ?? (existsSync(ownerPath) ? JSON.parse(readFileSync(ownerPath, 'utf8')) : {});
  const uncovered = new Set();

  for (const area of areas) {
    const summaryPath = join(root, 'coverage', area, 'coverage-summary.json');
    if (!existsSync(summaryPath)) {
      failures.push(`missing coverage summary: coverage/${area}/coverage-summary.json`);
      continue;
    }
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    for (const [path, metrics] of Object.entries(summary)) {
      if (path === 'total' || metrics.lines.total === 0 || metrics.lines.pct !== 0) continue;
      uncovered.add(normalizeSourcePath(root, path));
    }
  }

  for (const path of [...uncovered].sort()) {
    const owner = owners[path];
    if (!owner) {
      failures.push(`unowned 0% production file: ${path}`);
      continue;
    }
    const sourcePath = join(root, path);
    if (!existsSync(sourcePath)) {
      failures.push(`owned source is missing: ${path}`);
      continue;
    }
    const actualHash = sha256(readFileSync(sourcePath));
    if (actualHash !== owner.sourceSha256) {
      failures.push(`source changed without alternate-evidence review: ${path}`);
    }
    if (!Array.isArray(owner.evidence) || owner.evidence.length === 0) {
      failures.push(`owner has no executable evidence: ${path}`);
      continue;
    }
    for (const evidence of owner.evidence) {
      const evidencePath = join(root, evidence.path);
      if (!existsSync(evidencePath)) {
        failures.push(`evidence is missing for ${path}: ${evidence.path}`);
        continue;
      }
      const text = readFileSync(evidencePath, 'utf8');
      for (const marker of evidence.assertionMarkers ?? []) {
        if (!text.includes(marker)) failures.push(`assertion marker is missing for ${path}: ${evidence.path}`);
      }
    }
  }

  for (const path of Object.keys(owners).sort()) {
    if (!uncovered.has(path)) failures.push(`stale alternate-evidence owner for a covered or absent file: ${path}`);
  }

  return { failures, uncovered: [...uncovered].sort() };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = checkCriticalCoverage();
  if (result.failures.length > 0) {
    console.error(`SAPILUME_CRITICAL_COVERAGE_V1 failed (${result.failures.length})`);
    for (const failure of result.failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log(`SAPILUME_CRITICAL_COVERAGE_V1 passed ${result.uncovered.length} executable alternate owners`);
}
