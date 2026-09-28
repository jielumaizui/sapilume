export interface EndpointResponseSample {
  readonly sampleCount: number;
  readonly maxResponseBytes: number;
}

interface ObservedRequest {
  response(): Promise<{ body(): Promise<Uint8Array> } | null>;
  failure(): { errorText: string } | null;
}

/** A superseded browser request has no complete body and cannot count as a sample. */
export async function completedResponseBytes(request: ObservedRequest): Promise<number | null> {
  const response = await request.response();
  if (response === null) {
    if (request.failure()?.errorText === 'net::ERR_ABORTED') return null;
    throw new Error('required endpoint did not respond');
  }
  try {
    // body() settles on failed requests too; Playwright's finished() waits
    // only for requestfinished and can hang after requestfailed.
    return (await response.body()).byteLength;
  } catch (failure) {
    if (request.failure()?.errorText === 'net::ERR_ABORTED') return null;
    throw failure;
  }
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
