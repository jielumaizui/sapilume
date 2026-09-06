import type { SourceFolder, SourceFolderDeleteResponse } from '@sapilume/core/control-center/sources-contract';

/** Applies the delete response as one state transition, including every child CAS revision advanced by Core. */
export function mergeDeletedSourceFolder(
  folders: readonly SourceFolder[],
  deletedFolderId: string,
  response: SourceFolderDeleteResponse,
): readonly SourceFolder[] {
  const reparented = new Map(response.reparentedFolders.map((folder) => [folder.folderId, folder] as const));
  const merged = folders.flatMap((folder) => (folder.folderId === deletedFolderId ? [] : [reparented.get(folder.folderId) ?? folder]));
  const mergedIds = new Set(merged.map((folder) => folder.folderId));
  for (const folder of response.reparentedFolders) {
    if (!mergedIds.has(folder.folderId)) merged.push(folder);
  }
  return merged;
}
