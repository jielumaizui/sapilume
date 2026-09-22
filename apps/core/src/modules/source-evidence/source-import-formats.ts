export type SourceParserId = 'text' | 'markdown' | 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'html';

/** Parsers that run in the Core process; everything else runs in the bounded office worker. */
export type InProcessParserId = Extract<SourceParserId, 'text' | 'markdown'>;
export type OfficeParserId = Exclude<SourceParserId, InProcessParserId>;

/**
 * The single truth for which file formats can be imported, shared with the
 * browser bundle; behavior (parse) is bound in source-parsers.ts on the
 * owning Core side. One entry per parser/extension pair. Pure data only: this
 * module must stay free of Node imports so the browser bundle can pack it.
 */
export interface SourceImportFormat {
  readonly parserId: SourceParserId;
  readonly parserVersion: number;
  readonly fileExtension: string;
  readonly mediaTypes: readonly string[];
  /** Where the parser executes; office formats never load into the main bundle. */
  readonly execution: 'IN_PROCESS' | 'OFFICE_WORKER';
  /** True when the canonical text is derived by parsing instead of byte-preserving. */
  readonly parsedTransform: boolean;
}

export const SOURCE_IMPORT_FORMATS: readonly SourceImportFormat[] = [
  {
    parserId: 'text',
    parserVersion: 1,
    fileExtension: 'txt',
    mediaTypes: ['text/plain'],
    execution: 'IN_PROCESS',
    parsedTransform: false,
  },
  {
    parserId: 'markdown',
    parserVersion: 1,
    fileExtension: 'md',
    mediaTypes: ['text/markdown', 'text/x-markdown', 'text/plain'],
    execution: 'IN_PROCESS',
    parsedTransform: false,
  },
  {
    parserId: 'pdf',
    parserVersion: 1,
    fileExtension: 'pdf',
    mediaTypes: ['application/pdf'],
    execution: 'OFFICE_WORKER',
    parsedTransform: true,
  },
  {
    parserId: 'docx',
    parserVersion: 1,
    fileExtension: 'docx',
    mediaTypes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    execution: 'OFFICE_WORKER',
    parsedTransform: true,
  },
  {
    parserId: 'xlsx',
    parserVersion: 1,
    fileExtension: 'xlsx',
    mediaTypes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    execution: 'OFFICE_WORKER',
    parsedTransform: true,
  },
  {
    parserId: 'pptx',
    parserVersion: 1,
    fileExtension: 'pptx',
    mediaTypes: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    execution: 'OFFICE_WORKER',
    parsedTransform: true,
  },
  {
    parserId: 'html',
    parserVersion: 1,
    fileExtension: 'html',
    mediaTypes: ['text/html'],
    execution: 'OFFICE_WORKER',
    parsedTransform: true,
  },
];

/** The format truth a directory ScanCut freezes: one parserId@version pair per format. */
export function directoryParserFingerprint(): string {
  return SOURCE_IMPORT_FORMATS.map((format) => `${format.parserId}@${format.parserVersion}`).join(',');
}
