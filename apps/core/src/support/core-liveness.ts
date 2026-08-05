import {
  CoreLivenessPayloadSchema,
  type CoreLivenessPayload,
} from '@sapilume/contracts/runtime-descriptor';

const MAX_LIVENESS_RESPONSE_BYTES = 16 * 1024;

export class CoreLivenessProbeFailed extends Error {
  readonly code = 'CORE_LIVENESS_PROBE_FAILED';

  constructor(detail: string, cause?: unknown) {
    super(`core liveness probe failed: ${detail}`, cause === undefined ? undefined : { cause });
    this.name = 'CoreLivenessProbeFailed';
  }
}

/** An HTTP 200 counts only when it names the exact protected runtime descriptor. */
export function isCoreLivenessPayload(
  value: unknown,
  expectedRuntimeId: string,
): value is CoreLivenessPayload {
  const parsed = CoreLivenessPayloadSchema.safeParse(value);
  return parsed.success && parsed.data.runtimeId === expectedRuntimeId;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  if (response.body === null) {
    throw new Error('response body is missing');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) {
      break;
    }
    totalBytes += next.value.byteLength;
    if (totalBytes > MAX_LIVENESS_RESPONSE_BYTES) {
      const overflow = new Error(
        `response exceeded ${MAX_LIVENESS_RESPONSE_BYTES} bytes`,
      );
      try {
        await reader.cancel(overflow);
      } catch (cancelError) {
        throw new AggregateError(
          [overflow, cancelError],
          'oversized liveness response could not be cancelled',
        );
      }
      throw overflow;
    }
    chunks.push(next.value);
  }
  return JSON.parse(
    Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'),
  ) as unknown;
}

/** One bounded owner for installer/doctor liveness verification. */
export async function verifyCoreLiveness(input: {
  port: number;
  runtimeId: string;
  timeoutMs: number;
}): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${input.port}/health/live`, {
      signal: AbortSignal.timeout(input.timeoutMs),
    });
  } catch (error) {
    throw new CoreLivenessProbeFailed(
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  if (!response.ok) {
    throw new CoreLivenessProbeFailed(`HTTP ${response.status}`);
  }
  let body: unknown;
  try {
    body = await readBoundedJson(response);
  } catch (error) {
    throw new CoreLivenessProbeFailed(
      `invalid response body: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  if (!isCoreLivenessPayload(body, input.runtimeId)) {
    throw new CoreLivenessProbeFailed('response did not name the expected runtime');
  }
}
