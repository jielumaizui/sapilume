import { readFileSync } from 'node:fs';
import type { SourceFolder, SourceFolderDeleteResponse } from '@sapilume/core/control-center/sources-contract';
import { describe, expect, it } from 'vitest';
import { buildSourceFolderTree, mergeDeletedSourceFolder, sourceFolderOptionLabel, sourceFolderPath, validSourceFolderParents } from './source-folder-state';

describe('Source folder hierarchy', () => {
  const folder = (folderId: string, parentFolderId: string | null, displayName = folderId): SourceFolder => ({
    folderId,
    parentFolderId,
    displayName,
    folderRevision: 1,
  });

  it.each([100, 1_000, 10_000])('preserves all %i levels and excludes every descendant from parent choices', (count) => {
    const folders = Array.from({ length: count }, (_, index) => folder(`f-${index}`, index === 0 ? null : `f-${index - 1}`));
    const tree = buildSourceFolderTree(folders);
    expect(tree.options.map(({ folder: item }) => item.folderId)).toEqual(folders.map((item) => item.folderId));
    expect(tree.options.at(-1)?.depth).toBe(count - 1);
    expect(tree.invalidIds.size).toBe(0);
    expect(validSourceFolderParents(tree, 'f-0')).toEqual([]);
    expect(validSourceFolderParents(tree, `f-${count - 1}`).length).toBe(count - 1);
    expect(sourceFolderPath(tree, `f-${count - 1}`)).toBe(folders.map((item) => item.displayName).join(' / '));
    const label = sourceFolderOptionLabel(folders.at(-1)!, count - 1, 'en');
    expect(label).toContain(`Level ${count}`);
    expect(label.length).toBeLessThan(60);
  });

  it.each([100, 1_000, 10_000])('sorts %i siblings without excluding unrelated branches', (count) => {
    const siblings = Array.from({ length: count }, (_, index) => folder(`f-${index}`, 'root', `Name ${index.toString().padStart(5, '0')}`));
    const tree = buildSourceFolderTree([folder('root', null), ...[...siblings].reverse()]);
    expect(tree.options.slice(1).map(({ folder: item }) => item.folderId)).toEqual(siblings.map((item) => item.folderId));
    expect(tree.options.slice(1).every(({ depth }) => depth === 1)).toBe(true);
    expect(validSourceFolderParents(tree, 'f-0').length).toBe(count);
    expect(sourceFolderPath(tree, 'f-0')).toBe('root / Name 00000');
  });

  it('preserves locale-sorted preorder and input order for equal names', () => {
    const roots = [folder('z', null, 'Z'), folder('a', null, 'A'), folder('equal-1', null, 'Same'), folder('equal-2', null, 'Same')];
    const tree = buildSourceFolderTree([...roots, folder('child', 'a', 'Z child'), folder('grandchild', 'child', 'A grandchild')]);
    expect(tree.options.map(({ folder: item }) => item.folderId)).toEqual(['a', 'child', 'grandchild', 'equal-1', 'equal-2', 'z']);
    expect(sourceFolderOptionLabel(tree.byId.get('grandchild')!, 2, 'en')).toBe('— — A grandchild');
    expect(sourceFolderOptionLabel(roots[0]!, 99, 'zh')).toBe('— '.repeat(8) + '第 100 级 · Z');
  });

  it('keeps cycles and missing-parent branches visible while excluding them from mutation targets', () => {
    const folders = [
      folder('healthy', null),
      folder('self', 'self'),
      folder('a', 'b'),
      folder('b', 'a'),
      folder('orphan', 'missing'),
      folder('orphan-child', 'orphan'),
    ];
    const tree = buildSourceFolderTree(folders);
    expect(new Set(tree.options.map(({ folder: item }) => item.folderId))).toEqual(new Set(folders.map((item) => item.folderId)));
    expect(tree.invalidIds).toEqual(new Set(['self', 'a', 'b', 'orphan', 'orphan-child']));
    expect(validSourceFolderParents(tree, 'a').map(({ folder: item }) => item.folderId)).toEqual(['healthy']);
    for (const id of [...tree.invalidIds, 'missing']) expect(sourceFolderPath(tree, id)).toBeNull();
    expect(sourceFolderPath(tree, 'healthy')).toBe('healthy');
  });
});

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
    expect(deleteOwner).toContain('value: mergeDeletedSourceFolder(current.value, selectedFolder.folderId, deleted),');
    expect(deleteOwner).not.toContain('sourceFolders(');
  });
});
