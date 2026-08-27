import { type ArtifactCopySecurity, baselineArtifactCopySecurity } from './artifact-materializer.js';
import type { BackupSnapshotSecurity } from './backup-restore.js';
import { windowsArtifactCopySecurity } from './windows-artifact-copy-security.js';
import { windowsBackupSnapshotSecurity } from './windows-backup-snapshot-security.js';

export interface ArtifactSecurityPlatformPolicy {
  readonly artifactCopy: ArtifactCopySecurity;
  readonly rollbackSnapshot: BackupSnapshotSecurity;
}

export const baselineBackupSnapshotSecurity: BackupSnapshotSecurity = Object.freeze({
  finalizeClosedSnapshot() {},
});

export const baselineArtifactSecurityPlatformPolicy: ArtifactSecurityPlatformPolicy = Object.freeze({
  artifactCopy: baselineArtifactCopySecurity,
  rollbackSnapshot: baselineBackupSnapshotSecurity,
});

export const windowsArtifactSecurityPlatformPolicy: ArtifactSecurityPlatformPolicy = Object.freeze({
  artifactCopy: windowsArtifactCopySecurity,
  rollbackSnapshot: windowsBackupSnapshotSecurity,
});

/** The only host selection point for artifact-copy and rollback-snapshot security. */
export function createArtifactSecurityPlatformPolicy(platform: NodeJS.Platform): ArtifactSecurityPlatformPolicy {
  return platform === 'win32' ? windowsArtifactSecurityPlatformPolicy : baselineArtifactSecurityPlatformPolicy;
}

export const canonicalArtifactSecurityPlatformPolicy = createArtifactSecurityPlatformPolicy(process.platform);
