import { readUtf8RegularFileNoFollow, replaceUtf8RegularFileIfExact } from '@sapilume/agent-connector-bridge/safe-files';
import { canonicalJsonScj1 } from './canonical-json.js';

type FileDefinition = Readonly<{ path: string; content: string }>;
export type NativeFileDefinition = FileDefinition | Readonly<{ objectRef: string; files: readonly FileDefinition[] }>;
const invalid = (detail: string): Error => new Error(`NATIVE_DEFINITION_REFRESH_INVALID: ${detail}`);

function files(definition: NativeFileDefinition): readonly FileDefinition[] {
  return 'files' in definition ? definition.files : [definition];
}

/** Read only the canonical native owner's fixed paths. The caller authenticates the resulting definition against its old receipt. */
export function observeNativeFileDefinition(expected: NativeFileDefinition): NativeFileDefinition {
  const observed = files(expected).map(({ path }) => ({ path, content: readUtf8RegularFileNoFollow(path, 4 * 1024 * 1024).content }));
  return 'files' in expected ? { objectRef: expected.objectRef, files: observed } : observed[0]!;
}

/** A repair action may resume from a mixture of its exact old/new files, never from unknown bytes. */
export function replaceNativeFileDefinition(previous: unknown, next: NativeFileDefinition): void {
  const before = previous as NativeFileDefinition;
  if (typeof before !== 'object' || before === null || 'files' in before !== 'files' in next) throw invalid('definition shape differs');
  if ('files' in next && (!('files' in before) || before.objectRef !== next.objectRef || !Array.isArray(before.files)))
    throw invalid('definition identity differs');
  const previousFiles = files(before);
  const nextFiles = files(next);
  if (previousFiles.length !== nextFiles.length || previousFiles.length === 0 || previousFiles.length > 64)
    throw invalid('definition file denominator differs');
  const actual = nextFiles.map((file, index) => {
    const prior = previousFiles[index];
    if (
      typeof prior !== 'object' ||
      prior === null ||
      prior.path !== file.path ||
      typeof prior.content !== 'string' ||
      canonicalJsonScj1(prior, invalid) !== canonicalJsonScj1({ path: prior.path, content: prior.content }, invalid)
    )
      throw invalid('definition file differs');
    const current = readUtf8RegularFileNoFollow(file.path, 4 * 1024 * 1024).content;
    if (current !== prior.content && current !== file.content) throw invalid('definition changed outside this repair');
    return current;
  });
  for (const [index, file] of nextFiles.entries()) {
    if (actual[index] !== file.content) replaceUtf8RegularFileIfExact(file.path, actual[index]!, file.content);
  }
}
