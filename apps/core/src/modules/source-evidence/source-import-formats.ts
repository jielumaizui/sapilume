export type SourceParserId = 'text' | 'markdown';

/**
 * The single truth for which file formats can be imported, shared with the
 * browser bundle; behavior (parse) is bound in source-parsers.ts on the
 * owning Core side. One entry per parser/extension pair.
 */
export interface SourceImportFormat {
  readonly parserId: SourceParserId;
  readonly parserVersion: number;
  readonly fileExtension: string;
  readonly mediaTypes: readonly string[];
}

export const SOURCE_IMPORT_FORMATS: readonly SourceImportFormat[] = [
  {
    parserId: 'text',
    parserVersion: 1,
    fileExtension: 'txt',
    mediaTypes: ['text/plain'],
  },
  {
    parserId: 'markdown',
    parserVersion: 1,
    fileExtension: 'md',
    mediaTypes: ['text/markdown', 'text/plain'],
  },
];
