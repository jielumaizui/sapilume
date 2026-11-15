import type { DirectoryBindingView } from '@sapilume/core/control-center/directory-bindings-contract';

/** Pure DirectorySyncPanel decisions, extracted for direct unit tests. */

/** Scan observation polls the detail read with a one-entry page, never the full entry list. */
export const SCAN_OBSERVATION_ENTRY_LIMIT = 1;

/** Escape closes the inline retire confirmation. */
export function shouldCloseRetireDialog(key: string): boolean {
  return key === 'Escape';
}

/** Maps DIRECTORY_SYNC grant binding ids to their bound root paths for display. */
export function bindingRootPathById(bindings: readonly Pick<DirectoryBindingView, 'bindingId' | 'rootPath'>[]): ReadonlyMap<string, string> {
  return new Map(bindings.map((binding) => [binding.bindingId, binding.rootPath]));
}

/** The binding scope dimension renders the bound root path, never the raw UUID. */
export function formatScopeBinding(
  binding: { readonly mode: 'ANY' } | { readonly mode: 'EXACT'; readonly value: string },
  rootPaths: ReadonlyMap<string, string>,
  anyLabel: string,
): string {
  if (binding.mode !== 'EXACT') return anyLabel;
  return rootPaths.get(binding.value) ?? binding.value;
}
