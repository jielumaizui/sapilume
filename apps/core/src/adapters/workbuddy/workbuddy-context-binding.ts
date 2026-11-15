import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { assertNonSymlinkDirectory, readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { scanJsonObject } from '@sapilume/agent-connector-bridge/deferred-json';
import type { NativeContextBindingVerifier } from '../agent-connector/agent-connector-context-exchange.js';

type NativeTuple = { readonly nativeSessionId: string; readonly nativeTurnId: string };

/** Live routing metadata only: never decode message content, persist text, or select a latest Run. */
export function workBuddyContextBindingVerifier(profileRoot: string): NativeContextBindingVerifier {
  return async (native, parent, signal) => {
    const deadline = Date.now() + 1_000;
    let entries = 0;
    let bytes = 0;
    let matches = 0;
    const live = () => {
      if (signal.aborted || Date.now() >= deadline || ++entries > 2_000) throw new Error('WORKBUDDY_CONTEXT_BINDING_BUDGET');
    };
    try {
      if (
        [native.nativeSessionId, native.nativeTurnId, parent.nativeSessionId, parent.nativeTurnId].some(
          (id) => !id || id === '.' || id === '..' || /[\\/\0]/u.test(id),
        )
      )
        return false;
      const transcriptRoot = join(profileRoot, 'projects');
      assertNonSymlinkDirectory(profileRoot);
      assertNonSymlinkDirectory(transcriptRoot);
      for await (const entry of await opendir(transcriptRoot)) {
        live();
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const directory = join(transcriptRoot, entry.name);
        assertNonSymlinkDirectory(directory);
        const parentDirectory = join(directory, parent.nativeSessionId);
        const children = join(parentDirectory, 'subagents');
        try {
          assertNonSymlinkDirectory(parentDirectory);
          assertNonSymlinkDirectory(children);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        for await (const file of await opendir(children)) {
          live();
          if (!file.isFile() || file.isSymbolicLink() || !/^agent-[^\\/]+\.jsonl$/u.test(file.name)) continue;
          const snapshot = readUtf8RegularFileNoFollow(join(children, file.name), 8 * 1024 * 1024 - bytes);
          bytes += Buffer.byteLength(snapshot.content);
          if (bytes >= 8 * 1024 * 1024 || !snapshot.content.endsWith('\n')) return false;
          if (matchesDelegation(snapshot.content, native, parent, live)) matches += 1;
        }
      }
      live();
      return matches === 1;
    } catch {
      return false;
    }
  };
}

function matchesDelegation(content: string, native: NativeTuple, parent: NativeTuple, live: () => void): boolean {
  let matched = false;
  for (const line of content.split('\n')) {
    if (!line) continue;
    live();
    const fields = scanJsonObject(line, () => {
      throw new Error('WORKBUDDY_CONTEXT_METADATA_INVALID');
    });
    const read = (key: string): unknown => {
      const field = fields.get(key);
      return field === undefined ? undefined : JSON.parse(line.slice(field.start, field.end));
    };
    if (read('sessionId') !== native.nativeSessionId) continue;
    if (read('type') !== 'message' || read('role') !== 'user') continue;
    const provider = read('providerData');
    if (provider === null || typeof provider !== 'object' || Array.isArray(provider)) return false;
    const metadata = provider as Record<string, unknown>;
    if (metadata['conversationRequestId'] !== native.nativeTurnId) continue;
    if (
      metadata['rootRequestId'] !== parent.nativeTurnId ||
      ['isSummary', 'isCompacted', 'isCompactInternal', 'isMeta', 'skipRun'].some((key) => metadata[key] === true)
    )
      return false;
    matched = true;
  }
  return matched;
}
