import type { CognitionModelCallOptions } from '../cognition/cognition-model-port.js';

export const EMBEDDING_INPUT_MAX_UTF8_BYTES = 16 * 1024;
export const EMBEDDING_INDEX_MODEL_PURPOSE = 'EMBEDDING_INDEX';
export const EMBEDDING_QUERY_MODEL_PURPOSE = 'EMBEDDING_QUERY';

/** Narrow remote Embedding port. It has no permission, deletion or storage authority. */
export interface EmbeddingModelPort {
  embed(
    input: string,
    options: CognitionModelCallOptions,
  ): Promise<Float32Array>;
}
