export function allowedCapabilityResult(): 'ALLOWED';
export function capabilityErrorResult(error: unknown): 'DENIED' | `UNKNOWN(ERROR:${string})`;
export function capabilityTimeoutResult(): 'UNKNOWN(TIMEOUT)';
export function boundedCapabilityResult(
  operation: () => unknown | PromiseLike<unknown>,
  timeoutMs: number,
): Promise<'ALLOWED' | 'DENIED' | `UNKNOWN(ERROR:${string})` | 'UNKNOWN(TIMEOUT)'>;
