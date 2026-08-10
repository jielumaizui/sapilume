import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { MacosProcessStartMarkerProbe } from '../platform/macos-process-identity.js';
import type { RequestQuiescenceGate } from '../support/request-quiescence.js';
import { SessionEndWatcher } from '../support/session-end-watcher.js';
import type { CoreStack } from './core-stack.js';
import { supportErrorCode } from '../support/error-code.js';

/** Observes host-process exit and commits it through the current post-restore stack. */
export function buildSessionEndWatcher(
  currentStack: () => CoreStack,
  requestGate: RequestQuiescenceGate,
): SessionEndWatcher {
  const reportedErrors = new Set<string>();
  return new SessionEndWatcher(
    new MacosProcessStartMarkerProbe(config.codexHostProcessProbeTimeoutMs.value),
    config.codexHostProcessPollIntervalMs.value,
    config.codexHostProcessMaxWatches.value,
    async (request) => {
      const leaseId = `session-end-watch:${randomUUID()}`;
      await requestGate.enter(leaseId);
      try {
        currentStack().agentGateway.handleSessionEnded(request);
      } finally {
        requestGate.leave(leaseId);
      }
    },
    async (error) => {
      const errorCode = supportErrorCode(error);
      if (reportedErrors.has(errorCode)) return;
      const leaseId = `session-end-watch-error:${randomUUID()}`;
      await requestGate.enter(leaseId);
      try {
        const stack = currentStack();
        const detail = `Codex host-exit observation failed (${errorCode})`;
        stack.db.transaction(() => {
          stack.activityLog.record('SESSION_END_WATCH_FAILED', 'agent', 'codex', detail);
          stack.needsAttention.open('CONNECTOR_GAP', 'session-end-watcher', detail);
        });
        reportedErrors.add(errorCode);
      } catch (reportingError) {
        process.stderr.write(
          `[sapilume] session-end watcher failure could not be persisted (${supportErrorCode(reportingError)})\n`,
        );
      } finally {
        requestGate.leave(leaseId);
      }
    },
    async () => {
      if (reportedErrors.size === 0) return;
      const leaseId = `session-end-watch-recovery:${randomUUID()}`;
      await requestGate.enter(leaseId);
      try {
        const stack = currentStack();
        stack.db.transaction(() => {
          stack.needsAttention.resolveFor('CONNECTOR_GAP', 'session-end-watcher');
          stack.activityLog.record(
            'SESSION_END_WATCH_RECOVERED',
            'agent',
            'codex',
            'Codex host-exit observation recovered',
          );
        });
        reportedErrors.clear();
      } finally {
        requestGate.leave(leaseId);
      }
    },
  );
}
