/** Fixed local sizing estimate (one token per four UTF-8 bytes) for request
 * admission and window planning; never provider usage or billing. */
const MODEL_INPUT_APPROX_BYTES_PER_TOKEN = 4;

export function estimateModelInputTokens(utf8Bytes: number): number {
  return Math.max(1, Math.ceil(utf8Bytes / MODEL_INPUT_APPROX_BYTES_PER_TOKEN));
}
