import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { baselineArtifactCopySecurity } from './artifact-materializer.js';
import {
  baselineArtifactSecurityPlatformPolicy,
  baselineBackupSnapshotSecurity,
  canonicalArtifactSecurityPlatformPolicy,
  createArtifactSecurityPlatformPolicy,
  windowsArtifactSecurityPlatformPolicy,
} from './artifact-security-platform-policy.js';
import { windowsArtifactCopySecurity } from './windows-artifact-copy-security.js';
import { windowsBackupSnapshotSecurity } from './windows-backup-snapshot-security.js';

describe('artifact security platform policy', () => {
  it('keeps every non-Windows host on the exact baseline strategies', () => {
    expect(createArtifactSecurityPlatformPolicy('darwin')).toBe(baselineArtifactSecurityPlatformPolicy);
    expect(createArtifactSecurityPlatformPolicy('linux')).toBe(baselineArtifactSecurityPlatformPolicy);
    expect(baselineArtifactSecurityPlatformPolicy).toEqual({
      artifactCopy: baselineArtifactCopySecurity,
      rollbackSnapshot: baselineBackupSnapshotSecurity,
    });
  });

  it('selects only the two canonical Windows security owners on win32', () => {
    expect(createArtifactSecurityPlatformPolicy('win32')).toBe(windowsArtifactSecurityPlatformPolicy);
    expect(windowsArtifactSecurityPlatformPolicy).toEqual({
      artifactCopy: windowsArtifactCopySecurity,
      rollbackSnapshot: windowsBackupSnapshotSecurity,
    });
  });

  it('binds the canonical policy to the actual host once', () => {
    expect(canonicalArtifactSecurityPlatformPolicy).toBe(createArtifactSecurityPlatformPolicy(process.platform));
  });

  it('injects one required security policy into exactly six materializers and the rollback snapshot owner', () => {
    const productionSources = readdirSync(new URL('.', import.meta.url), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts'))
      .map((entry) => ({ name: entry.name, source: readFileSync(new URL(entry.name, import.meta.url), 'utf8') }));
    const artifactCopyConsumers = productionSources
      .filter(({ source }) => source.includes('copySecurity: canonicalArtifactSecurityPlatformPolicy.artifactCopy'))
      .map(({ name }) => name)
      .sort();
    const rollbackConsumers = productionSources
      .filter(({ source }) => source.includes('snapshotSecurity: canonicalArtifactSecurityPlatformPolicy.rollbackSnapshot'))
      .map(({ name }) => name)
      .sort();

    expect(artifactCopyConsumers).toEqual([
      'development-install-artifacts.ts',
      'external-asset-inventory.ts',
      'external-asset-refresh.ts',
      'legacy-managed-output-materializer.ts',
      'package-candidate.ts',
      'stable-runtime-materializer.ts',
    ]);
    expect(rollbackConsumers).toEqual(['package-upgrade.ts']);
    expect(readFileSync(new URL('artifact-materializer.ts', import.meta.url), 'utf8')).not.toContain("process.platform === 'win32'");
  });
});
