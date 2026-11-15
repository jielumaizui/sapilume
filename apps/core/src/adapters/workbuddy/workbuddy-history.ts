import { opendir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertNonSymlinkDirectory } from '@sapilume/agent-connector-bridge/safe-files';
import { readWorkBuddyTranscript, readWorkBuddyChildTranscript } from '@sapilume/agent-connector-bridge/workbuddy-transcript-files';
import { type WorkBuddyNativeRange, WorkBuddyProtocolError } from '@sapilume/agent-connector-bridge/workbuddy-native';
import type { ConversationHistoryEvent } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  NormalizedConversationHistoryReader,
  type NormalizedConversationHistorySession,
  type NormalizedConversationHistorySnapshot,
  type NormalizedConversationHistorySource,
} from '../agent-connector/normalized-conversation-history-reader.js';

export const WORKBUDDY_HISTORY_READER_ID = 'workbuddy-native-transcript';
export const WORKBUDDY_HISTORY_READER_VERSION = 2;

type Snapshot = NormalizedConversationHistorySnapshot<WorkBuddyNativeRange>;
export type WorkBuddyHistorySource = NormalizedConversationHistorySource<NormalizedConversationHistorySession, WorkBuddyNativeRange, Snapshot>;
type Budget = { signal: AbortSignal; deadlineAtMs: number };
function live(input: Budget): void {
  if (input.signal.aborted || Date.now() >= input.deadlineAtMs) throw new WorkBuddyProtocolError('WORKBUDDY_HISTORY_CANCELLED_OR_EXPIRED');
}

/** Only the public projects/transcript owner; no private DB or last-session guessing. */
export class WorkBuddyNativeHistorySource implements WorkBuddyHistorySource {
  private sessions = new Map<string, string>();
  constructor(private readonly profileRoot: string) {}

  async listSessions(input: Budget): Promise<readonly NormalizedConversationHistorySession[]> {
    const found = new Map<string, string>();
    const root = join(this.profileRoot, 'projects');
    const result: NormalizedConversationHistorySession[] = [];
    let entries = 0;
    live(input);
    try {
      assertNonSymlinkDirectory(this.profileRoot);
      assertNonSymlinkDirectory(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.sessions = found;
      return [];
    }
    for await (const directory of await opendir(root)) {
      live(input);
      if (++entries > 20_000) throw new WorkBuddyProtocolError('WORKBUDDY_DISCOVERY_LIMIT');
      if (!directory.isDirectory() || directory.isSymbolicLink()) continue;
      const directoryPath = join(root, directory.name);
      assertNonSymlinkDirectory(directoryPath);
      for await (const file of await opendir(directoryPath)) {
        live(input);
        if (++entries > 20_000) throw new WorkBuddyProtocolError('WORKBUDDY_DISCOVERY_LIMIT');
        if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith('.jsonl')) continue;
        const sessionId = file.name.slice(0, -6);
        if (found.has(sessionId)) throw new WorkBuddyProtocolError('WORKBUDDY_DUPLICATE_SESSION');
        const path = join(directoryPath, file.name);
        // Discovery is names only. Original text is opened only for the exact requested session.
        found.set(sessionId, path);
        result.push({ nativeSessionId: sessionId, updatedAtMs: null });
      }
    }
    this.sessions = found;
    return result.sort((a, b) => a.nativeSessionId.localeCompare(b.nativeSessionId));
  }

  async read(input: Budget & { nativeSessionId: string }): Promise<Snapshot> {
    live(input);
    if (!this.sessions.has(input.nativeSessionId)) await this.listSessions(input);
    const path = this.sessions.get(input.nativeSessionId);
    if (path === undefined) throw new WorkBuddyProtocolError('WORKBUDDY_HISTORY_SESSION_UNKNOWN');
    const snapshot = readWorkBuddyTranscript(this.profileRoot, path, input.nativeSessionId);
    const children = new Map<string, WorkBuddyNativeRange['messages'][number][]>();
    const childRoot = join(dirname(path), input.nativeSessionId, 'subagents');
    let childrenExist = false;
    try {
      assertNonSymlinkDirectory(join(dirname(path), input.nativeSessionId));
      assertNonSymlinkDirectory(childRoot);
      childrenExist = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (childrenExist) {
      let count = 0;
      const files: string[] = [];
      for await (const child of await opendir(childRoot)) {
        live(input);
        if (++count > 1000) throw new WorkBuddyProtocolError('WORKBUDDY_DISCOVERY_LIMIT');
        if (!child.isFile() || child.isSymbolicLink() || !child.name.endsWith('.jsonl')) continue;
        files.push(child.name);
      }
      // Stable file order, retaining the native causal order within each child transcript.
      for (const name of files.sort()) {
        live(input);
        const childSnapshot = readWorkBuddyChildTranscript(this.profileRoot, join(childRoot, name), input.nativeSessionId, name.slice(0, -6));
        for (const range of childSnapshot.ranges) {
          if (!range.active || range.missingReason !== null) throw new WorkBuddyProtocolError(range.missingReason ?? 'WORKBUDDY_CHILD_BRANCH_RETIRED');
          for (const message of range.messages) {
            const root = message.nativeEvent?.parentTurnId;
            if (!root || !snapshot.ranges.some((parent) => parent.turnId === root)) throw new WorkBuddyProtocolError('WORKBUDDY_CHILD_PARENT_MISSING');
            const values = children.get(root) ?? [];
            values.push(message);
            children.set(root, values);
          }
        }
      }
    }
    live(input);
    return {
      nativeSessionId: input.nativeSessionId,
      turns: snapshot.ranges.map((range) => ({
        ...range,
        messages: [...range.messages, ...(children.get(range.turnId) ?? [])],
        missingReason: !range.active
          ? 'WORKBUDDY_BRANCH_RETIRED'
          : (range.missingReason ??
            [...range.messages, ...(children.get(range.turnId) ?? [])].find((message) => message.missingReason !== null)?.missingReason ??
            null),
      })),
    };
  }
}

function events(range: WorkBuddyNativeRange): readonly ConversationHistoryEvent[] {
  if (!range.active) return [];
  let stopCycle = 0;
  return range.messages.flatMap((message): ConversationHistoryEvent[] => {
    if (message.role === 'ASSISTANT') stopCycle += 1;
    if (message.text === null || message.text.length === 0) return [];
    return [
      {
        nativeTurnId: message.nativeEvent?.parentTurnId ?? range.turnId,
        nativeEvent: message.nativeEvent ?? null,
        eventKind: message.role === 'USER' ? 'USER_PROMPT_SUBMITTED' : 'ASSISTANT_STOP_OBSERVED',
        payload: message.text,
        occurredAtMs: message.occurredAtMs,
        stopCycle: message.role === 'ASSISTANT' ? stopCycle : null,
      },
    ];
  });
}

export class WorkBuddyConversationHistoryReader extends NormalizedConversationHistoryReader<
  NormalizedConversationHistorySession,
  WorkBuddyNativeRange,
  Snapshot
> {
  constructor(source: WorkBuddyHistorySource) {
    super(source, {
      readerId: 'workbuddy-native-transcript',
      readerVersion: WORKBUDDY_HISTORY_READER_VERSION,
      errorPrefix: 'WORKBUDDY_HISTORY',
      rangeKey: (range) => `request:${range.turnId}`,
      events,
      unavailableMissingReason: (range) => range.missingReason ?? 'WORKBUDDY_ORIGINAL_RANGE_MISSING',
    });
  }
}
