export interface EndpointResponseSample {
  readonly sampleCount: number;
  readonly maxResponseBytes: number;
}

/** Every required route must be observed before its real response body can satisfy the byte budget. */
export function requiredEndpointBudgetFailures(
  observations: readonly Readonly<Record<string, EndpointResponseSample>>[],
  requiredPaths: readonly string[],
  byteLimit: number,
): string[] {
  const failures: string[] = [];
  for (const path of requiredPaths) {
    const endpointSamples = observations.map((observation) => observation[path]).filter((sample) => sample !== undefined);
    const sampleCount = endpointSamples.reduce((total, sample) => total + sample.sampleCount, 0);
    if (sampleCount === 0) {
      failures.push(`MISSING_REQUIRED_ENDPOINT:${path}`);
      continue;
    }
    const maxResponseBytes = Math.max(...endpointSamples.map((sample) => sample.maxResponseBytes));
    if (maxResponseBytes > byteLimit) failures.push(`RESPONSE_BYTE_BUDGET:${path}:${maxResponseBytes}>${byteLimit}`);
  }
  return failures;
}
