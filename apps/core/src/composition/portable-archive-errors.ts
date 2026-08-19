export class PortableArchiveExportError extends Error {
  constructor(readonly code: 'PORTABLE_ARCHIVE_CUT_FAILED' | 'PORTABLE_ARCHIVE_CUT_CONFLICT') {
    super('portable archive cut could not be prepared');
    this.name = 'PortableArchiveExportError';
  }
}

export function portableArchiveInvalid(detail: string): PortableArchiveExportError {
  return new PortableArchiveExportError(
    detail === 'conflict' ? 'PORTABLE_ARCHIVE_CUT_CONFLICT' : 'PORTABLE_ARCHIVE_CUT_FAILED',
  );
}
