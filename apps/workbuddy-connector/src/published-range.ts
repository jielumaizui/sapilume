import { setTimeout } from 'node:timers/promises';
import { readWorkBuddyChildTranscript, readWorkBuddyTranscript } from '@sapilume/agent-connector-bridge/workbuddy-transcript-files';
import { type WorkBuddyHook, WorkBuddyProtocolError } from '@sapilume/agent-connector-bridge/workbuddy-native';
export interface WorkBuddyTranscriptReadPort {
  readonly profileRoot: string;
  readonly readTranscript?: typeof readWorkBuddyTranscript;
}

/** A bounded publication race retry, with authorization rechecked before every later read. */
export async function readPublishedRange(hook: WorkBuddyHook, port: WorkBuddyTranscriptReadPort, eligible: () => Promise<boolean>) {
  const delays = [0, 25, 75, 200];
  for (const [attempt, delay] of delays.entries()) {
    if (attempt !== 0) {
      await setTimeout(delay);
      if (!(await eligible())) return null;
    }
    try {
      const snapshot = hook.child
        ? readWorkBuddyChildTranscript(port.profileRoot, hook.transcriptPath, hook.sessionId, hook.agentId!)
        : (port.readTranscript ?? readWorkBuddyTranscript)(port.profileRoot, hook.transcriptPath, hook.sessionId);
      const range = snapshot.ranges.find((value) => value.turnId === hook.turnId);
      if (range === undefined) throw new WorkBuddyProtocolError('WORKBUDDY_TURN_NOT_PUBLISHED');
      return range;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (
        attempt === delays.length - 1 ||
        !['ENOENT', 'CONNECTOR_PATH_CHANGED', 'WORKBUDDY_TRANSCRIPT_NOT_SETTLED', 'WORKBUDDY_TURN_NOT_PUBLISHED'].includes(code ?? '')
      )
        throw error;
    }
  }
  throw new WorkBuddyProtocolError('WORKBUDDY_TURN_NOT_PUBLISHED');
}
