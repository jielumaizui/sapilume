import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertNonSymlinkDirectory, readUtf8RegularFileNoFollow } from './safe-files.js';
import { parseWorkBuddyTranscript, WORKBUDDY_TRANSCRIPT_MAX_BYTES, WorkBuddyProtocolError, nativeRecord, nativeString } from './workbuddy-native.js';

/** Caller must hold the exact capture/history permission before invoking this IO boundary. */
export function readWorkBuddyTranscript(profileRoot: string, transcriptPath: string, sessionId: string) {
  const transcriptRoot = resolve(profileRoot, 'projects');
  const path = resolve(transcriptPath);
  const within = relative(transcriptRoot, path);
  if (
    !isAbsolute(transcriptPath) ||
    within.startsWith(`..${sep}`) ||
    isAbsolute(within) ||
    within.split(sep).length !== 2 ||
    basename(path) !== `${sessionId}.jsonl`
  ) {
    throw new WorkBuddyProtocolError('WORKBUDDY_TRANSCRIPT_SCOPE_INVALID');
  }
  assertNonSymlinkDirectory(profileRoot);
  assertNonSymlinkDirectory(transcriptRoot);
  assertNonSymlinkDirectory(dirname(path));
  const snapshot = readUtf8RegularFileNoFollow(join(transcriptRoot, within), WORKBUDDY_TRANSCRIPT_MAX_BYTES);
  return { identity: snapshot.identity, ranges: parseWorkBuddyTranscript(Buffer.from(snapshot.content, 'utf8'), sessionId) };
}

/** Child location comes from the native Hook; parent identity is checked before any read. */
export function readWorkBuddyChildTranscript(profileRoot: string, transcriptPath: string, parentSessionId: string, agentId: string) {
  const transcriptRoot = resolve(profileRoot, 'projects');
  const path = resolve(transcriptPath);
  const parts = relative(transcriptRoot, path).split(sep);
  if (
    !isAbsolute(transcriptPath) ||
    parts.length !== 4 ||
    parts[0] === '..' ||
    parts[1] !== parentSessionId ||
    parts[2] !== 'subagents' ||
    parts[3] !== `${agentId}.jsonl` ||
    /[\\/]/u.test(agentId)
  ) {
    throw new WorkBuddyProtocolError('WORKBUDDY_CHILD_SCOPE_INVALID');
  }
  assertNonSymlinkDirectory(profileRoot);
  assertNonSymlinkDirectory(transcriptRoot);
  for (let index = 1; index < parts.length; index++) assertNonSymlinkDirectory(join(transcriptRoot, ...parts.slice(0, index)));
  const snapshot = readUtf8RegularFileNoFollow(path, WORKBUDDY_TRANSCRIPT_MAX_BYTES);
  const first = snapshot.content.split('\n').find((line) => line.length > 0);
  if (first === undefined) throw new WorkBuddyProtocolError('WORKBUDDY_TURN_NOT_PUBLISHED');
  const sessionId = nativeString(nativeRecord(JSON.parse(first))['sessionId']);
  return { identity: snapshot.identity, ranges: parseWorkBuddyTranscript(Buffer.from(snapshot.content, 'utf8'), sessionId, parentSessionId) };
}
