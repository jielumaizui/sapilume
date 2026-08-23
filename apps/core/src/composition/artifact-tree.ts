import { closeRegularFileNoFollowSync, openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';
import { type ArtifactFileV1, type ArtifactTreeInput, walkArtifactFilesV1WithOpen } from './artifact-tree-base.js';

export type { ArtifactFileV1 } from './artifact-tree-base.js';

export function walkArtifactFilesV1(input: ArtifactTreeInput): readonly ArtifactFileV1[] {
  return walkArtifactFilesV1WithOpen(input, openRegularFileNoFollowSync, closeRegularFileNoFollowSync);
}
