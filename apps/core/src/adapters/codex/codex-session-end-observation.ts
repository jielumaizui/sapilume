import { randomUUID } from 'node:crypto';
import type { CoreStack } from '../../composition/core-stack.js';
import { config } from '../../config.js';
import { supportErrorCode } from '../../support/error-code.js';
import type { ApplicationAdmissionGate } from '../../support/request-quiescence.js';
import { type CodexPlatformPolicy, createCodexPlatformPolicy } from './codex-platform-policy.js';
import { SessionEndWatcher } from './codex-session-end-watcher.js';
import { CODEX_SESSION_END_GAP_OBJECT_KEY } from './codex-support-identity.js';

/** Observes host-process exit and commits it through the current post-restore stack. */
export function buildSessionEndWatcher(
  currentStack: () => CoreStack,
  admissionGate: ApplicationAdmissionGate,
  platformPolicy: CodexPlatformPolicy = createCodexPlatformPolicy(),
): SessionEndWatcher {
  const reportedErrors = new Set<string>();
  const processProbe = platformPolicy.createProcessStartMarkerProbe(config.codexHostProcessProbeTimeoutMs.value);
  return new SessionEndWatcher(
    processProbe,
    config.codexHostProcessPollIntervalMs.value,
    config.codexHostProcessMaxWatches.value,
    async (request) => {
      const leaseId = `session-end-watch:${randomUUID()}`;
      await admissionGate.enter(leaseId, 'MUTATION');
      try {
        currentStack().codexAdapter.handleExtensionSessionEnded(request);
      } finally {
        admissionGate.leave(leaseId);
      }
    },
    async (error) => {
      const errorCode = supportErrorCode(error);
      if (reportedErrors.has(errorCode)) return;
      const leaseId = `session-end-watch-error:${randomUUID()}`;
      await admissionGate.enter(leaseId, 'MUTATION');
      try {
        const stack = currentStack();
        const detail = `Codex host-exit observation failed (${errorCode})`;
        stack.db.transaction(() => {
          stack.activityLog.record('SESSION_END_WATCH_FAILED', 'agent', 'codex', detail);
          stack.needsAttention.open('CONNECTOR_GAP', CODEX_SESSION_END_GAP_OBJECT_KEY, detail);
        });
        reportedErrors.add(errorCode);
      } catch (reportingError) {
        process.stderr.write(`[sapilume] session-end watcher failure could not be persisted (${supportErrorCode(reportingError)})\n`);
      } finally {
        admissionGate.leave(leaseId);
      }
    },
    async () => {
      if (reportedErrors.size === 0) return;
      const leaseId = `session-end-watch-recovery:${randomUUID()}`;
      await admissionGate.enter(leaseId, 'MUTATION');
      try {
        const stack = currentStack();
        stack.db.transaction(() => {
          stack.needsAttention.resolveFor('CONNECTOR_GAP', CODEX_SESSION_END_GAP_OBJECT_KEY);
          stack.activityLog.record('SESSION_END_WATCH_RECOVERED', 'agent', 'codex', 'Codex host-exit observation recovered');
        });
        reportedErrors.clear();
      } finally {
        admissionGate.leave(leaseId);
      }
    },
  );
}
