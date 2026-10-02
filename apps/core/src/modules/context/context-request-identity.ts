import { createHash } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { ContextRequest } from './context-contract.js';

export const CONTEXT_REQUEST_IDENTITY_VERSION = 'context-request-v2';
export function contextQueryDigest(taskText: string, currentCwd: string | null): string {
  return digest([taskText, currentCwd]);
}

/** Bind the original query without retaining another copy of its text or cwd. */
export function contextRequestIdentity(request: ContextRequest, cognitionWatermark: string, dependencyDigest: string): string {
  const { taskText, currentCwd, deadlineMs: _deadline, signal: _signal, ...scope } = request;
  return canonicalJsonScj1({
    version: CONTEXT_REQUEST_IDENTITY_VERSION,
    queryDigest: contextQueryDigest(taskText, currentCwd),
    scopeDigest: digest({ consumer: 'AGENT_RUN', purpose: 'CONTEXT_DELIVERY', scope, cognitionWatermark }),
    dependencyDigest,
  });
}

export function readContextRequestIdentity(value: string): { readonly queryDigest: string; readonly dependencyDigest: string } | null {
  try {
    const identity = JSON.parse(value) as Record<string, unknown>;
    if (
      identity === null ||
      identity.version !== CONTEXT_REQUEST_IDENTITY_VERSION ||
      ![identity.queryDigest, identity.scopeDigest, identity.dependencyDigest].every((part) => typeof part === 'string' && /^[0-9a-f]{64}$/u.test(part))
    )
      return null;
    return { queryDigest: identity.queryDigest as string, dependencyDigest: identity.dependencyDigest as string };
  } catch {
    return null;
  }
}

export function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJsonScj1(value)).digest('hex');
}
