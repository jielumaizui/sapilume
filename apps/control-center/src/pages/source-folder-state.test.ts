import { readFileSync } from 'node:fs';
import type { SourceFolder, SourceFolderDeleteResponse } from '@sapilume/core/control-center/sources-contract';
import { describe, expect, it } from 'vitest';
import { mergeDeletedSourceFolder } from './source-folder-state';

describe('Source folder delete state', () => {
  it('atomically installs the returned child CAS revisions for immediate follow-up commands', () => {
    const parent: SourceFolder = { folderId: 'parent', parentFolderId: null, displayName: 'Parent', folderRevision: 1 };
    const child: SourceFolder = { folderId: 'child', parentFolderId: parent.folderId, displayName: 'Child', folderRevision: 1 };
    const grandchild: SourceFolder = { folderId: 'grandchild', parentFolderId: child.folderId, displayName: 'Grandchild', folderRevision: 1 };
    const concurrentlyCreatedChild: SourceFolder = {
      folderId: 'concurrent-child',
      parentFolderId: null,
      displayName: 'Concurrent child',
      folderRevision: 2,
    };
    const response: SourceFolderDeleteResponse = {
      deleted: true,
      reparentedFolders: [{ ...child, parentFolderId: null, folderRevision: 2 }, concurrentlyCreatedChild],
    };

    const merged = mergeDeletedSourceFolder([parent, child, grandchild], parent.folderId, response);
    expect(merged).toEqual([response.reparentedFolders[0], grandchild, concurrentlyCreatedChild]);
    const currentChild = merged.find((folder) => folder.folderId === child.folderId)!;
    expect([
      {
        kind: 'rename',
        folderId: currentChild.folderId,
        parentFolderId: currentChild.parentFolderId,
        displayName: 'Renamed',
        expectedFolderRevision: currentChild.folderRevision,
      },
      {
        kind: 'move',
        folderId: currentChild.folderId,
        parentFolderId: 'destination',
        displayName: currentChild.displayName,
        expectedFolderRevision: currentChild.folderRevision,
      },
      {
        kind: 'delete',
        folderId: currentChild.folderId,
        expectedFolderRevision: currentChild.folderRevision,
      },
    ]).toEqual([
      expect.objectContaining({ kind: 'rename', expectedFolderRevision: 2 }),
      expect.objectContaining({ kind: 'move', expectedFolderRevision: 2 }),
      expect.objectContaining({ kind: 'delete', expectedFolderRevision: 2 }),
    ]);
  });

  it('uses the delete response directly without issuing a folder-list refetch', () => {
    const page = readFileSync(new URL('./SourcesPage.tsx', import.meta.url), 'utf8');
    const deleteOwner = page.slice(page.indexOf('const deleteFolder = async () => {'), page.indexOf('const rows = useMemo'));

    expect(deleteOwner).toContain('const deleted = await sourcesClient.deleteSourceFolder({');
    expect(deleteOwner).toContain('setFolders((current) => mergeDeletedSourceFolder(current, selectedFolder.folderId, deleted));');
    expect(deleteOwner).not.toContain('sourceFolders(');
  });
});
