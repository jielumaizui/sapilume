import { scheduler } from 'node:timers/promises';
import type { ActivityLog } from './activity-log.js';
import type { NeedsAttention } from './needs-attention.js';
import { supportErrorCode } from './error-code.js';

export type ActivitySupportWarning = 'ACTIVITY_LOG_WRITE_FAILED';

export interface ActivitySupportResult {
  readonly warning: ActivitySupportWarning | null;
  /** Present only when both support projections failed to persist diagnostics. */
  readonly reportingFailure: AggregateError | null;
}

export interface ActivitySupportProjection {
  transaction<T>(operation: () => T): T;
  activityLog: ActivityLog;
  needsAttention: NeedsAttention;
}

/**
 * Activity Log and Needs Attention are support projections, never the
 * authority for an already committed domain action.  Their diagnostics stay
 * bounded and visible without changing the command's truthful outcome.
 */
export function recordActivityWithAttention(
  projection: ActivitySupportProjection,
  kind: string,
  objectType: string,
  objectId: string,
  summary: string,
): ActivitySupportResult {
  try {
    projection.transaction(() => {
      projection.activityLog.record(kind, objectType, objectId, summary);
      projection.needsAttention.resolveFor('ACTIVITY_LOG_WRITE_FAILED', kind);
    });
    return { warning: null, reportingFailure: null };
  } catch (activityError) {
    try {
      projection.needsAttention.open('ACTIVITY_LOG_WRITE_FAILED', kind, `${kind} support record failed with ${supportErrorCode(activityError)}`);
      return { warning: 'ACTIVITY_LOG_WRITE_FAILED', reportingFailure: null };
    } catch (attentionError) {
      const reportingFailure = new AggregateError([activityError, attentionError], `${kind} activity log and Needs Attention writes both failed`);
      process.stderr.write(`[sapilume] ${reportingFailure.message}\n`);
      return { warning: 'ACTIVITY_LOG_WRITE_FAILED', reportingFailure };
    }
  }
}

/**
 * Keeps a committed domain transaction and its best-effort support projection
 * in separate timer turns. The support write cannot turn an already committed
 * command into an HTTP failure, and two durable SQLite commits cannot occupy
 * one uninterrupted event-loop turn.
 */
export async function recordActivityAfterCommit(
  projection: ActivitySupportProjection,
  kind: string,
  objectType: string,
  objectId: string,
  summary: string,
): Promise<ActivitySupportResult> {
  await scheduler.wait(0);
  return recordActivityWithAttention(projection, kind, objectType, objectId, summary);
}
