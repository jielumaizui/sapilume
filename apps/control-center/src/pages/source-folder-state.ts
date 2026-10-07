import type { SourceFolder, SourceFolderDeleteResponse } from '@sapilume/core/control-center/sources-contract';

export interface SourceFolderOption {
  readonly folder: SourceFolder;
  readonly depth: number;
}

export interface SourceFolderTree {
  readonly byId: ReadonlyMap<string, SourceFolder>;
  readonly children: ReadonlyMap<string | null, readonly SourceFolder[]>;
  readonly options: readonly SourceFolderOption[];
  readonly invalidIds: ReadonlySet<string>;
}

export function buildSourceFolderTree(folders: readonly SourceFolder[]): SourceFolderTree {
  const byId = new Map(folders.map((folder) => [folder.folderId, folder]));
  const children = new Map<string | null, SourceFolder[]>();
  for (const folder of folders) {
    const siblings = children.get(folder.parentFolderId) ?? [];
    siblings.push(folder);
    children.set(folder.parentFolderId, siblings);
  }
  const compare = (left: SourceFolder, right: SourceFolder) => left.displayName.localeCompare(right.displayName);
  for (const siblings of children.values()) siblings.sort(compare);
  const options: SourceFolderOption[] = [];
  const visited = new Set<string>();
  const stack = (children.get(null) ?? []).map((folder) => ({ folder, depth: 0 })).reverse();
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (visited.has(next.folder.folderId)) continue;
    visited.add(next.folder.folderId);
    options.push(next);
    const descendants = children.get(next.folder.folderId) ?? [];
    for (let index = descendants.length - 1; index >= 0; index--) stack.push({ folder: descendants[index]!, depth: next.depth + 1 });
  }
  const invalidFolders = folders.filter((folder) => !visited.has(folder.folderId)).sort(compare);
  const invalidIds = new Set(invalidFolders.map((folder) => folder.folderId));
  // Keep disconnected/cyclic folders visible for filtering, without presenting a false hierarchy.
  for (const folder of invalidFolders) options.push({ folder, depth: 0 });
  return { byId, children, options, invalidIds };
}

export function validSourceFolderParents(tree: SourceFolderTree, selectedFolderId: string | null): readonly SourceFolderOption[] {
  const excluded = new Set<string>();
  const pending = selectedFolderId === null ? [] : [selectedFolderId];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (excluded.has(id)) continue;
    excluded.add(id);
    for (const child of tree.children.get(id) ?? []) pending.push(child.folderId);
  }
  return tree.options.filter(({ folder }) => !excluded.has(folder.folderId) && !tree.invalidIds.has(folder.folderId));
}

/** Only rendered Source rows request a breadcrumb; never materialize every ancestor path. */
export function sourceFolderPath(tree: SourceFolderTree, folderId: string): string | null {
  if (tree.invalidIds.has(folderId)) return null;
  const names: string[] = [];
  const visited = new Set<string>();
  let cursor: string | null = folderId;
  while (cursor !== null) {
    const folder = tree.byId.get(cursor);
    if (folder === undefined || visited.has(cursor)) return null;
    visited.add(cursor);
    names.push(folder.displayName);
    cursor = folder.parentFolderId;
  }
  return names.reverse().join(' / ');
}

export function sourceFolderOptionLabel(folder: SourceFolder, depth: number, locale: string): string {
  const indentation = '— '.repeat(Math.min(depth, 8));
  const level = depth > 8 ? (locale === 'zh' ? `第 ${depth + 1} 级 · ` : `Level ${depth + 1} · `) : '';
  return `${indentation}${level}${folder.displayName}`;
}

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
