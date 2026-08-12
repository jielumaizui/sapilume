import type { sourcesClient } from '../../api/sources-client';

export type SourceDetail = Awaited<ReturnType<typeof sourcesClient.sourceDetail>>;
export type SourceFolders = Awaited<ReturnType<typeof sourcesClient.sourceFolders>>['folders'];
export type DeletePreview = Awaited<ReturnType<typeof sourcesClient.sourceDeletePreview>>;
export type DeletePreviewPage = Awaited<ReturnType<typeof sourcesClient.sourceDeletePreviewItems>>;
export type DeleteOperation = Awaited<ReturnType<typeof sourcesClient.sourceDeleteStatus>>;

export interface DeleteDialogState {
  readonly mode: DeletePreview['mode'];
  readonly preview: DeletePreview | null;
  readonly page: DeletePreviewPage | null;
  readonly cursor: number;
  readonly history: readonly number[];
  readonly error: unknown | null;
}
